# Launch infrastructure in AWS (#2198)

Approved by Quest on 2026-12-13: "the launch AWS setup (small RDS Postgres, scan worker, S3, Secrets Manager/SSM,
CloudWatch alarms), about $60-100/mo, paid from credits. Stay in us-east-2." Launch scope: free beta, no paywall,
mail sent from the user's own mailbox over SMTP / app password.

**Not deployed by this repository.** Nothing here has run against AWS. Every command below is for Quest, from a
machine signed in to the production account with an administrator login. The existing hourly backup to
`dazl-prod-backups-<account>` is not touched.

| file | what it is |
| --- | --- |
| `template.yaml` | the CloudFormation stack: RDS PostgreSQL 16 (optional), read-only instance policy for `/dazl/prod/*` and the database secret, alarms, alarm relay to Telegram, monthly budget |
| `ssm-env.sh` | copies the production env into SSM SecureStrings (`push`), lists names (`list`), writes it back to a new file (`pull`) |
| `dazl-scan-worker.service`, `run-scan-worker.sh` | the scan worker as its own process on the same instance (installed, off until the flag is on) |
| `web/test/aws-launch-2198.test.ts` | the template's safety properties and both scripts, against stand-ins (no AWS) |

## Read this first: what the code allows today

1. **Production cannot move to Postgres yet.** `web/lib/db/pg-port-status.ts` lists 137 modules that still read and
   write the SQLite file directly, so a production instance on `DATABASE_URL` would split its data between two stores.
   `scripts/pg-cutover.mts copy` refuses the real copy for that reason (checked on this branch: "refused: 137 modules
   still use the raw SQLite handle"), and `/api/ready` answers 503 (`checks.split`) on Postgres while the list is not
   empty. The RDS instance can be created now, but it serves a **rehearsal copy only** until the port is finished
   (docs/PLATFORM.md "Postgres cutover", tracking #354). Hence the decision in `CreateDatabase` (below).
2. **The scan worker exists** (`web/scripts/scan-worker.mts`, `lib/scan/worker.ts`, #836, run on staging) and only
   works on the SQLite file with `DAZL_SCAN_SHARED_QUEUE=1` for **every** process. It stays idle on Postgres. With the
   flag on, `/api/scan` refuses first-play Claude Web Search requests with 503 `qa_isolation_unavailable`
   (`strictLocalTopologySupported`, `lib/scan/qa-provider-policy.ts`). Production runs with the flag off today. So the
   unit is shipped, and turning it on is Quest's decision (step 8).
3. **No upload bucket is needed.** The app keeps no files: CSV import goes into the database and CSV export is streamed
   in the response (`app/api/leads/export/route.ts`). The only S3 bucket is the existing backup bucket.
4. **No scan heartbeat or queue-age metric exists** for CloudWatch (the app has no AWS SDK). Scan progress is already
   watched from outside: `/api/health/deep` reports `scan_progress`, and the off-server uptime check
   (`ops/offhost-aws`) alarms on it. The alarms here cover the instance and the database.
5. **SNS may be refused.** `ops/offhost-aws/README.md` records that the organisation's policy refused an SNS topic.
   So alarms can go through a small relay function to the off-server check's alert function, which sends to the
   production Telegram chat (`AlarmDestination=offhost-telegram`). The budget mails directly and needs no SNS.

## Decisions taken (Quest, 2026-12-13)

1. `CreateDatabase=false`. No RDS until the SQLite-to-Postgres port is finished (the 137 modules in
   `web/lib/db/pg-port-status.ts`). The template stays with the database off.
2. `AlarmDestination=sns-email`. The address is the one Quest gave in the project chat. It is not written in this public
   repository: pass it as `AlarmEmail` on the command line (step 3). AWS mails a confirmation link first; alarms reach
   the address only after it is clicked.
3. Scan worker: `DAZL_SCAN_SHARED_QUEUE` stays `0` for launch. Turn it on (step 8) only after the first production
   deploy is stable.
4. A non-rotating database user is **required before any Postgres cutover** (step 10 and docs/PLATFORM.md).
5. SSM SecureStrings for the production env and the US$100 monthly budget: approved, us-east-2 only.

Deploy gate (unchanged): #2198 merges when CI is green, a fresh off-server backup of the database and the env/secrets is
taken, then Quest gives the go before the production deploy.

## Decisions for Quest

| parameter | choices | recommendation |
| --- | --- | --- |
| `CreateDatabase` | `true` / `false`, no default | `true` only if a rehearsal copy is wanted now (about US$26 a month for db.t4g.small, US$14 for db.t4g.micro); otherwise `false` and update the stack to `true` when the Postgres port is done |
| `AlarmDestination` | `offhost-telegram` / `sns-email` / `none`, no default | `offhost-telegram` if the `dazl-offhost-uptime` stack exists (step 1 checks), else `sns-email` (may be refused by the organisation), else `none` |
| `DbInstanceClass` | `db.t4g.small` (default) / `db.t4g.micro` / `db.t4g.medium` | small, as approved; micro saves about US$12 a month for a rehearsal |
| scan worker | flag off (today) / on | off until the Claude Web Search refusal above is acceptable or fixed in code |

## Runbook

Run from the root of a checkout of this branch. Every AWS command names the region; the template itself refuses any
other region (`Rules: OnlyUsEast2`).

### 0. Before you start

- The production instance must be running and serving. It was stopped on 2026-12-13 for a resize and is serving again
  (dazl.ai/api/health answered ok on commit f9d57e25 later that day); check `/api/health` before step 1.
- AWS CLI v2, signed in as an administrator of the production account:

```bash
export AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2
aws sts get-caller-identity --query '[Account,Arn]' --output text
```

### 1. Look up the values the stack needs (read-only)

```bash
EIP=<the production Elastic IP>
INSTANCE=$(aws ec2 describe-addresses --public-ips "$EIP" --query 'Addresses[0].InstanceId' --output text)
aws ec2 describe-instances --instance-ids "$INSTANCE" --output table --query \
  'Reservations[0].Instances[0].{type:InstanceType,state:State.Name,vpc:VpcId,az:Placement.AvailabilityZone,subnet:SubnetId,groups:join(`,`,SecurityGroups[].GroupId),profile:IamInstanceProfile.Arn}'
```

Set from that output (`groups` should be one group; if it lists several, use the one the instance was given for the
app, the same group `ops/aws/prod-deploy-ssh-role.md` calls `GROUP`):

```bash
APP_SG=<sg-...>; VPC=<vpc-...>; AZ=<us-east-2x>
aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" --output table \
  --query 'Subnets[].[SubnetId,AvailabilityZone,CidrBlock]'
SUBNETS=<subnet in $AZ>,<subnet in another zone>   # two zones are required by RDS, even for one instance
```

If `profile` is not `None`, the instance already has a role; attach the read policy to it instead of making one:

```bash
aws iam get-instance-profile --instance-profile-name <name after "instance-profile/"> --query 'InstanceProfile.Roles[0].RoleName' --output text
EXISTING_ROLE=<that role name>     # leave empty when profile is None
```

For `AlarmDestination=offhost-telegram`, the off-server check must exist and deliver:

```bash
aws lambda invoke --region us-east-2 --function-name dazl-offhost-uptime-alert \
  --cli-binary-format raw-in-base64-out --payload '{"test":true}' /dev/stdout     # {"sent":true} and a Telegram message
```

### 2. Validate

```bash
cd web && node --experimental-strip-types --no-warnings --import ./test/helpers/net-fence.ts --test test/aws-launch-2198.test.ts && cd ..
aws cloudformation validate-template --region us-east-2 --template-body file://ops/aws/launch/template.yaml --query Description
```

### 3. Create the stack (without the budget; it is added in step 6)

`--no-execute-changeset` shows what would be made; review it, then run the same command without that flag.

```bash
aws cloudformation deploy --region us-east-2 --stack-name dazl-launch \
  --template-file ops/aws/launch/template.yaml --capabilities CAPABILITY_NAMED_IAM \
  --tags project=dazl component=launch --no-execute-changeset \
  --parameter-overrides \
    CreateDatabase=false AlarmDestination=sns-email AlarmEmail=<the address Quest gave> \
    InstanceId="$INSTANCE" AppSecurityGroupId="$APP_SG" VpcId="$VPC" DbSubnetIds="$SUBNETS" \
    DbAvailabilityZone="$AZ" DbInstanceClass=db.t4g.small ExistingInstanceRoleName="$EXISTING_ROLE"
aws cloudformation describe-change-set --region us-east-2 --stack-name dazl-launch \
  --change-set-name "$(aws cloudformation list-change-sets --region us-east-2 --stack-name dazl-launch --query 'Summaries[-1].ChangeSetName' --output text)" \
  --query 'Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType]' --output table
```

Then the same `deploy` command without `--no-execute-changeset`. With the database it takes about 10 to 20 minutes.

```bash
aws cloudformation describe-stacks --region us-east-2 --stack-name dazl-launch --query 'Stacks[0].[StackStatus,Outputs]' --output json
```

If it fails, `aws cloudformation describe-stack-events --region us-east-2 --stack-name dazl-launch --max-items 15`
names the resource and the reason; a create that fails rolls back on its own. A refusal of `AlarmTopic` means the
organisation forbids SNS: delete the rolled-back stack and choose another `AlarmDestination`.

### 4. Give the instance its role

Only when `EXISTING_ROLE` was empty (the stack made a profile). This changes nothing that runs on the instance:

```bash
PROFILE=$(aws cloudformation describe-stacks --region us-east-2 --stack-name dazl-launch --query "Stacks[0].Outputs[?OutputKey=='InstanceProfileName'].OutputValue" --output text)
aws ec2 associate-iam-instance-profile --region us-east-2 --instance-id "$INSTANCE" --iam-instance-profile Name="$PROFILE"
```

On the instance, if it has the AWS CLI (`command -v aws`; it is not required by anything that runs today):
`aws sts get-caller-identity` shows the role, and `aws ssm get-parameters-by-path --path /dazl/other` is refused.

### 5. Prove the alarm path

```bash
aws cloudwatch set-alarm-state --region us-east-2 --alarm-name dazl-launch-ec2-cpu --state-value ALARM --state-reason "test from the runbook"
```

A message "dazl AWS ALARM: dazl-launch-ec2-cpu" arrives (Telegram or email; for email, confirm the subscription link
first), and "OK again" at the alarm's next evaluation, within about 5 minutes. With `offhost-telegram`, the relay's
log group `/aws/lambda/dazl-launch-alarm-relay` has one line per alarm, never the message.

### 6. Add the monthly budget

A separate update, so a refusal (Budgets is called through its us-east-1 endpoint, which a region policy may block)
cannot roll back the database. Parameters not named keep their values:

```bash
aws cloudformation deploy --region us-east-2 --stack-name dazl-launch \
  --template-file ops/aws/launch/template.yaml --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides BudgetEmail=<address> MonthlyBudgetUsd=100
```

It counts gross cost with credits **not** subtracted (with credits counted it would read about zero and never warn),
for the whole account. Mails at 60% and 100% of actual spend and at a 100% forecast. If the update is refused, create
the same budget in the Billing console and leave `BudgetEmail` empty.

### 7. Copy the production env into SSM

Today the settings and secrets exist only in the release env on the instance's disk. This keeps a copy, one
SecureString per setting under `/dazl/prod/env/`, which the instance can read and nobody else but administrators.
The paid data/search vendor keys (`APOLLO_*`, `TINYFISH_*`, `ZEROBOUNCE_*`, `DAZL_PAID_VENDORS`) are never copied
(owner rule: free sources only). The file is streamed over ssh into the script, never saved on this machine, and no
value is printed (`PROD` = however you reach the instance over ssh):

```bash
LIVE=$(ssh PROD 'sudo bash -s' < ops/backup/live-release.sh)      # the live release directory (read-only)
ssh PROD "sudo cat '$LIVE/.release.env'" | bash ops/aws/launch/ssm-env.sh push --from - --dry-run   # names only
ssh PROD "sudo cat '$LIVE/.release.env'" | bash ops/aws/launch/ssm-env.sh push --from -
bash ops/aws/launch/ssm-env.sh list
```

The live release's `.release.env` is used, not the run env file, because it is what the running app loaded
(deploy-prod.sh builds it from the live process's env plus the run env, and settings were changed in it directly on
2026-12-13). Push again after every env change. `push` only writes settings that have a value: when a setting is removed or
emptied, delete its parameter too (`aws ssm delete-parameter --region us-east-2 --name /dazl/prod/env/<NAME>`), or a
later `pull` brings the old value back. To rebuild an env file on a new or rebuilt host with the stack's
role: `bash ops/aws/launch/ssm-env.sh pull --to /home/ubuntu/dazl-run.env.from-ssm` (a new file, mode 600). Never run
`aws ssm get-parameter --with-decryption` in a shared terminal.

### 8. The scan worker (only if Quest turns it on)

Cheapest: the same instance, no second one. Install (changes nothing while the flag is off; the unit is skipped):

```bash
scp ops/aws/launch/run-scan-worker.sh ops/aws/launch/dazl-scan-worker.service PROD:/tmp/
ssh PROD 'sudo install -o root -g root -m 755 /tmp/run-scan-worker.sh /usr/local/lib/dazl-prod/ \
  && sudo install -o root -g root -m 644 /tmp/dazl-scan-worker.service /etc/systemd/system/ && sudo systemctl daemon-reload'
```

To turn it on (accepting that first-play Claude Web Search requests answer 503 while it is on):

1. Add `DAZL_SCAN_SHARED_QUEUE=1` to the run env (`/home/ubuntu/dazl-pr16-run.env`). It reaches the app at the next
   deploy, which builds the release env from it. Every process must have it: the app's kicks and the worker then
   claim through the one work queue in the SQLite file, one claim per scan.
2. After that deploy: `sudo systemctl enable --now dazl-scan-worker`, then
   `journalctl -u dazl-scan-worker -n 20` shows `[scan-worker] started instance=worker-... shared_queue=on`.
3. After the next scan: `work_queue.claimed_by` names `worker-...` or the app's instance, and
   `systemctl show -p MemoryPeak dazl-scan-worker` gives the real peak (staging measured only 150 MB idle; the unit
   caps it at 1 GB). The app keeps claiming too; the worker adds a claimer, it does not take scans away from the app.
4. After **every** deploy or rollback: `sudo systemctl restart dazl-scan-worker` (deploy-prod.sh does not; the worker
   otherwise keeps running the previous release's code).

To turn it off: `sudo systemctl disable --now dazl-scan-worker`, set `DAZL_SCAN_SHARED_QUEUE=0` in the run env, deploy
(removing the line is not enough: deploy-prod.sh keeps the live process's value for any key the run env leaves out).

### 9. Postgres rehearsal (only with `CreateDatabase=true`)

A rehearsal, from a copy of the database, with production untouched and still on SQLite. Run on the instance (only it
can reach the database), as the app user, in a quiet hour. The admin password is read from the RDS-managed secret
into a mode-600 file and removed at the end; it is never typed. It does pass on `pg-cutover.mts`'s command line
(the tool's own interface), where other local users of the box could see it in the process list while a command
runs; the tool masks it in its own output.

```bash
# the RDS certificate bundle, for sslmode=verify-full (AWS's published location; check it against the RDS docs)
sudo curl -fsSo /etc/dazl-prod/rds-us-east-2-bundle.pem https://truststore.pki.rds.amazonaws.com/us-east-2/us-east-2-bundle.pem
sudo chmod 644 /etc/dazl-prod/rds-us-east-2-bundle.pem
SECRET=<DatabaseSecretArn output>; HOST=<DatabaseEndpoint output>
umask 077; URLFILE=$(mktemp)
# needs the AWS CLI on the box and the role of step 4; without them, run the next command on your own machine and
# pipe its output over ssh into the same python3 line on the box
aws secretsmanager get-secret-value --region us-east-2 --secret-id "$SECRET" --query SecretString --output text \
  | python3 -c 'import json,sys,urllib.parse as u; s=json.load(sys.stdin); q=lambda x: u.quote(x, safe=""); print("postgresql://"+q(s["username"])+":"+q(s["password"])+"@"+sys.argv[1]+":5432/dazl?sslmode=verify-full&sslrootcert=/etc/dazl-prod/rds-us-east-2-bundle.pem")' "$HOST" > "$URLFILE"
# a consistent copy of the live database (the online backup API; the live file is only read)
LIVE=<the live release directory, as step 7 printed it>
COPY=/var/tmp/dazl-rehearsal-$(date -u +%Y%m%dT%H%M%SZ).db
(cd "$LIVE/web" && node -e 'require("better-sqlite3")(process.argv[1],{readonly:true}).backup(process.argv[2]).then(()=>console.log("copied"))' /home/ubuntu/dazl-data/dazl-pr16.db "$COPY")
cd "$LIVE/web"
node --experimental-strip-types --no-warnings scripts/pg-cutover.mts plan   --from "$COPY" --to "$(cat "$URLFILE")" --tenants | tee /var/tmp/dazl-rehearsal-plan.txt   # dry run, writes nothing
node --experimental-strip-types --no-warnings scripts/pg-cutover.mts copy   --from "$COPY" --to "$(cat "$URLFILE")" --rehearsal
node --experimental-strip-types --no-warnings scripts/pg-cutover.mts verify --from "$COPY" --to "$(cat "$URLFILE")"          # exit 0 = stores match
node --experimental-strip-types --no-warnings scripts/pg-cutover.mts rollback --from "$(cat "$URLFILE")" --to "$COPY.back.db"  # the way back, verified
rm -f "$URLFILE" "$COPY" "$COPY.back.db"
```

Exit codes: 0 done or matching, 1 stores differ, 2 usage, 3 refused. Keep the `plan` output and the timings. `copy`
refuses a target that holds other rows, so a second rehearsal needs an empty database: the simplest is a new one
(run it before the `rm` above, or rebuild `$URLFILE` first),
`node -e 'const pg=require("pg");const c=new pg.Client(process.argv[1]);c.connect().then(()=>c.query("CREATE DATABASE dazl_r2")).then(()=>c.end())' "$(cat "$URLFILE")"`
from `$LIVE/web`, then `/dazl_r2` in place of `/dazl` in the address.

### 10. The real cutover, later (not possible today)

Only once `web/lib/db/pg-port-status.ts` is empty, and as docs/PLATFORM.md "Postgres cutover" describes. Before it:

- a dedicated application user in the database whose password does **not** rotate, its address stored as
  `/dazl/prod/env/DATABASE_URL`: the RDS-managed admin secret is rotated by RDS every 7 days, so an address built from
  it would stop working;
- the scan worker stays off (it idles on Postgres); scans run inside the app;
- one maintenance window: fresh SQLite backup and restore test; stop every writer (both `dazl-prod@` units, the
  worker, the session worker, the follow-up crontab, the Hermes tunnel); `pg-cutover.mts copy` (no `--rehearsal`),
  then `verify` exit 0; set `DATABASE_URL` in the run env and deploy; `/api/ready` must answer 200 with
  `store.engine: "pg"`, `migrations.applied` = `migrations.shipped` and `checks.split.ok: true`; keep the SQLite file
  read-only and never delete it.

**Rollback to SQLite** (the same section of docs/PLATFORM.md): stop the app; if nothing was written on Postgres, set
`DATABASE_URL=` (empty) in the run env and deploy (the untouched SQLite file serves again). If writes happened on Postgres:
`pg-cutover.mts rollback --from <postgres address> --to /home/ubuntu/dazl-data/dazl-from-pg-<date>.db` (a new file,
verified), point `DB_PATH` at it, set `DATABASE_URL=` (empty), deploy. Removing the line is not enough: deploy-prod.sh keeps
the live process's value for any key the run env leaves out, and a non-empty `DATABASE_URL` selects Postgres. `/api/ready` then reports `store.engine: "sqlite"`.

### 11. Verify

```bash
aws cloudformation describe-stacks --region us-east-2 --stack-name dazl-launch --query 'Stacks[0].StackStatus'   # CREATE_COMPLETE / UPDATE_COMPLETE
aws rds describe-db-instances --region us-east-2 --db-instance-identifier dazl-launch-pg --query \
  'DBInstances[0].[DBInstanceStatus,EngineVersion,StorageEncrypted,PubliclyAccessible,DeletionProtection,BackupRetentionPeriod,MultiAZ]'
aws cloudwatch describe-alarms --region us-east-2 --alarm-name-prefix dazl-launch- --query 'MetricAlarms[].[AlarmName,StateValue,length(AlarmActions)]' --output table
bash ops/aws/launch/ssm-env.sh list | wc -l
curl -s https://dazl.ai/api/ready      # production still: "engine":"sqlite"
```

### Remove

Deletion protection stops an accidental delete. To remove the database on purpose (a final snapshot is kept; it
costs about US$0.095 per GB-month until deleted):

```bash
aws rds modify-db-instance --region us-east-2 --db-instance-identifier dazl-launch-pg --no-deletion-protection --apply-immediately
aws cloudformation delete-stack --region us-east-2 --stack-name dazl-launch
```

The SSM parameters are not part of the stack. `delete-parameters` takes at most ten names a call, so delete them in
batches and stop on any name it could not delete:

```bash
aws ssm describe-parameters --region us-east-2 --parameter-filters Key=Path,Option=Recursive,Values=/dazl/prod/env \
  --query 'Parameters[].Name' --output text | tr '\t' '\n' | xargs -r -n 10 sh -c '
    bad=$(aws ssm delete-parameters --region us-east-2 --names "$@" --query InvalidParameters --output text)
    [ -z "$bad" ] || [ "$bad" = None ] || { echo "not deleted: $bad" >&2; exit 255; }' _
```
Detach the instance profile first if step 4 associated it (`aws ec2 describe-iam-instance-profile-associations`, then
`disassociate-iam-instance-profile`).

## Cost

On-demand list prices for us-east-2 as I know them (June 2026 knowledge, no lookup possible from here): **approximate,
confirm in the AWS Pricing Calculator.** 730 hours a month. Credits pay all of it; the budget watches the gross figure.

| item | basis | US$/month |
| --- | --- | ---: |
| EC2 t4g.medium (existing) | $0.0336/h | 24.53 |
| EBS gp3 root volume (existing; size assumed 30 GB, check with `describe-volumes`) | $0.08/GB | 2.40 |
| Elastic IP, public IPv4 (existing) | $0.005/h | 3.65 |
| S3 backups (existing, unchanged) | small encrypted copies, 30-day expiry | ~1-3 |
| RDS db.t4g.small PostgreSQL, Single-AZ | $0.032/h | 23.36 |
| RDS gp3 storage 20 GB | $0.115/GB | 2.30 |
| RDS automated backups, 7 days | free up to the provisioned size | ~0 |
| Secrets Manager (the RDS-managed secret) | $0.40/secret + $0.05/10k calls | 0.40 |
| SSM standard SecureString parameters, aws/ssm and aws/rds keys | no charge | 0 |
| CloudWatch alarms, 7 standard | $0.10 each (10 free under the free tier) | 0-0.70 |
| alarm relay Lambda, its logs | a few runs a month | ~0 |
| AWS Budgets, one budget | first budgets free | 0 |
| data transfer out | first 100 GB/month free | 0 |
| **total with db.t4g.small** | | **about 58-61** |
| total with db.t4g.micro ($0.016/h) | | about 46-49 |
| total with `CreateDatabase=false` | | about 32-35 |

Inside the approved US$60-100. What could push it up: CPU above the t4g baseline for long stretches (t4g runs
"unlimited"; surplus is $0.04 per vCPU-hour; the `ec2-cpu-credits` alarm warns first), RDS storage growing past 20 GB
(capped at 50 GB, about $3.45 more), outbound traffic over 100 GB, a kept final snapshot after removal.

## What is not verified

- Nothing has been deployed or run against AWS: not `validate-template`, not `cfn-lint` (neither is available here).
  The YAML parses and every reference resolves (the test), and the safety properties are held by the test.
- Whether the organisation's policy allows SNS topics (recorded as refused once), Budgets (us-east-1 endpoint), and a
  template `Rules` assertion on `AWS::Region`; whether `dazl-offhost-uptime` is deployed.
- The relay against the real alert function: only its message text is tested.
- On the box: the release's Node runs `--experimental-strip-types` (staging's does), the prebuilt release carries `pg`
  (a devDependency; the prebuilt workflow runs a full `npm ci`), the AWS CLI is installed, the worker's real memory peak.
- The prices above.
