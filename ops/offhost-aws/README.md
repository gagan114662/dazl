# Off-server uptime check in AWS

Private tracker: GetFoolish/dazl-qa#31 and #32. Approved by the owner on 2026-12-08; alerts go to the production
Telegram bot (owner, same day). No SNS and no SES: the account's organisation forbids creating an SNS topic.

The probe in `ops/uptime` runs on the production server, so it cannot say that the server itself is off. The GitHub
schedule (`.github/workflows/offhost-uptime.yml`) is meant to run every 5 minutes and in practice ran 4 times in 31
hours. This check runs in AWS instead, in the account that hosts the lead engine (us-east-2), once a minute.

**Not deployed by this repository.** Nothing here runs until someone with access to the AWS account does the two
steps under "Deploy".

## What it does

Every minute the probe function asks three addresses (10 seconds each, TLS verified, redirects not followed):

| check | address (a stack parameter) | healthy means |
| --- | --- | --- |
| app health | `https://dazl.ai/api/health` | 200 with `"ok": true` |
| app deep health | `https://dazl.ai/api/health/deep` | 200, `"ok": true`, and every component in `"checks"` ok |
| lead engine deep health | `https://api.dazl.ai/dazl/health/deep` | the same |

Every answer is one of three things, by the rules of `ops/uptime/probe.mjs` (a test gives both probes the same
answers and requires the same verdict):

- **ok**: healthy, as in the table.
- **slow** (deep checks only): no answer within 10 seconds, or the only components that are not ok are merely late:
  the engine's database saying "a check is still under way", or an app component reporting `timeout`. Not confirmed
  down.
- **down**: anything else. Another status, a redirect, a page that is not JSON, a component that failed, a
  connection that failed; for the plain health address also no answer within 10 seconds.

When it speaks (one run a minute; the settings are stack parameters):

| setting | default | meaning |
| --- | --- | --- |
| `FailuresBeforeAlert` | 3 | a first message goes out when this many |
| `AlertWindow` | 5 | of this many last runs were not ok |
| `GoodRunsBeforeRecovery` | 3 | healthy runs in a row before "back" is said |
| `ReminderMinutes` | 60 | at most one reminder per this long while it stays bad |

- Three bad runs in a row are told at the third, about 3 minutes. A check that flaps (fail, fail, ok, fail, ...) is
  told at the fourth run: 3 of the last 5.
- It says **DOWN** only when `FailuresBeforeAlert` of those runs were really down. Otherwise it says **SLOW (not
  confirmed down)**: sustained slowness is one SLOW message, never DOWN. A SLOW that turns into DOWN is told once, at
  once.
- After a message: **one** reminder at most every `ReminderMinutes` (STILL DOWN / STILL SLOW), sent on a run that
  failed, and **one** BACK UP (or NOT SLOW NOW) after `GoodRunsBeforeRecovery` healthy runs in a row. A check that
  flaps after its alert sends no BACK UP / DOWN pairs.
- Checks that change in the same minute share one message (the whole server off is one message, not three).

A message says what is down, since when (UTC), what answered (the status and the first 200 characters, with anything
that looks like a token or a key removed) and the address to look at:

```
dazl DOWN: app health (https://dazl.ai/api/health)
Since 2026-12-08 10:00 UTC (3 of the last 3 checks).
What answered: HTTP 502: "<html> <h1>502 Bad Gateway</h1> </html>"
Look at: https://dazl.ai/api/health

Checked from AWS, outside the server.
```

### Where the messages go

To the destination production already uses: the `OPS_ALERT_WEBHOOK_URL` address of `ops/uptime/README.md` (a Telegram
`https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>` address, or any https webhook that takes JSON with
`text`). The request is built by the same function as in `ops/uptime/probe.mjs` (a test fails when the two differ).

That address is a secret: it carries the bot's token. It lives in one SSM SecureString parameter. The stack is given
only the parameter's **name**; the alert function reads the value when it runs and keeps it for the life of its
container. It is never a stack parameter, an environment variable, a log line or part of an error.

### The check on the check

A second schedule runs every 10 minutes and asks whether the probe has completed a run in the last 10 minutes (the
probe records that in its state, at least every 5 minutes, and only after anything it had to say was sent). If not:
one message "dazl uptime check (AWS) is NOT RUNNING", a reminder every `ReminderMinutes`, and one message when it
runs again. This catches the probe's schedule being off, the probe failing every run, and its state being unwritable.

## What is in the stack

`template.yaml`, 14 resources, all named after the stack:

- two EventBridge rules: `rate(1 minute)` to the probe, `rate(10 minutes)` to the alert function's self-check;
- two Lambda functions (Node.js 22, arm64, 128 MB, no dependency): the **probe** (`index.js`: asks, decides) and
  the **alert** function (`alert.js`: sends, and does the self-check);
- two SSM standard parameters for state, two log groups kept 30 days, two roles, two "do not retry" settings and
  two permissions for the rules.

Why two functions rather than one: CloudFormation takes 4096 characters of inline code per function, and inline is
what lets one command deploy this with no bucket. The split also means the function that reads answers from the
internet cannot read the alert address:

- probe role: write its own log group, read and write its own state, invoke the alert function;
- alert role: write its own log group, read the one SecureString (decrypt only through SSM, only with the
  AWS-managed key `aws/ssm`), read the probe's state, read and write the self-check's state.

State is SSM standard parameters rather than a DynamoDB table: they cost nothing and two small values are all there
is to keep (per check that is not healthy: its last `AlertWindow` runs as letters, when the trouble began, when and
what was last said). The state the first version wrote is still read.

The template carries a copy of `index.js` and `alert.js` made smaller by `embed.mjs`: comments, indentation and the
spaces and line breaks JavaScript does not need are removed; nothing is renamed. The embed step also folds the shared plain-health
readiness predicate from `ops/health-smoke.mjs` into the standalone probe. The embed check enforces the 4096-character inline limit.
After changing either function or the shared predicate:

```
node ops/offhost-aws/embed.mjs
cd web && node --experimental-strip-types --import ./test/helpers/net-fence.ts --test test/offhost-aws-probe-32.test.ts
```

The tests run the copy in the template, and fail while it is not the current code.

## Deploy

Needs the AWS CLI signed in to the lead engine's account.

### 1. Put the alert address in a SecureString, without printing it

The address is already on the production server (`/etc/dazl-uptime/env`, one line `OPS_ALERT_WEBHOOK_URL=...`). Pipe
it from there straight into SSM, so it is never shown, never in the shell history and never in a file on this
machine (`PROD` = however you reach the server over ssh):

```
ssh PROD "sudo sed -n 's/^OPS_ALERT_WEBHOOK_URL=//p' /etc/dazl-uptime/env" | head -1 | tr -d "\n\r'\"" \
  | aws ssm put-parameter --region us-east-2 --name /dazl/offhost-uptime/alert-url \
      --type SecureString --overwrite --value file:///dev/stdin > /dev/null
```

No `--key-id`: the parameter must be encrypted with the AWS-managed key `aws/ssm`, which is the default. To see that
it is there without reading it:

```
aws ssm describe-parameters --region us-east-2 \
  --parameter-filters Key=Name,Values=/dazl/offhost-uptime/alert-url \
  --query 'Parameters[].[Name,Type,KeyId,LastModifiedDate]' --output text
```

Never run `aws ssm get-parameter --with-decryption` on it in a shared terminal: that prints the bot's token.

### 2. Create the stack

```
aws cloudformation deploy --region us-east-2 --stack-name dazl-offhost-uptime \
  --template-file ops/offhost-aws/template.yaml --capabilities CAPABILITY_IAM \
  --tags project=dazl component=offhost-uptime
```

Then send the test alert (below) and see it arrive in Telegram.

In the first 10 minutes there may be one "NOT RUNNING" message followed by "RUNNING again": the self-check can run
before the probe's first run.

## Update

The same `aws cloudformation deploy` command. To change a setting add, for example,
`--parameter-overrides FailuresBeforeAlert=4 AlertWindow=6`; parameters that are not named keep their values. An
update does not reset the state. `AlertWindow` is never taken as smaller than `FailuresBeforeAlert` or
`GoodRunsBeforeRecovery`.

A new alert address: repeat step 1. No deploy is needed. The alert function keeps the old address for the life of
its container (minutes to hours), so send a test alert afterwards: if it fails once, the next try reads the new one.

## Test alert

Sends one message "dazl test alert from the off-server check (AWS)" and checks nothing:

```
aws lambda invoke --region us-east-2 --function-name dazl-offhost-uptime-alert \
  --cli-binary-format raw-in-base64-out --payload '{"test":true}' /dev/stdout
```

It prints `{"sent":true}` when the destination took the message. An `errorMessage` there says why not, without the
address: `alert not delivered (HTTP 401)` (the destination refused: wrong token or chat), `no usable alert
destination` (the parameter does not hold a usable address), or an AWS error naming the parameter (missing, or not
readable).

To see what each run found: the log group `/aws/lambda/dazl-offhost-uptime-probe` has one line per run, written
before anything is sent (`k` is `o` ok, `s` slow, `d` down). The log group `/aws/lambda/dazl-offhost-uptime-alert`
has one line per invocation of the alert function: `{"kind":"test"|"alert"|"selfcheck","sent":true|false}` (`alert` =
the probe had something to say), with `error` when it failed; never the message or the address.

## Remove

```
aws cloudformation delete-stack --region us-east-2 --stack-name dazl-offhost-uptime
aws ssm delete-parameter --region us-east-2 --name /dazl/offhost-uptime/alert-url
```

The first removes everything in the stack, log groups and state included. The SecureString is not part of the
stack, so the second removes it.

## Cost

About US$0.10 to US$0.25 a month at list price in us-east-2, and close to nothing while the account is inside the
free allowances:

- Lambda: about 47,500 runs a month at 128 MB, a second or two each: about US$0.10 to US$0.20 (inside the
  always-free allowance of 1 million runs and 400,000 GB-seconds if the account uses little else).
- CloudWatch logs: about 30 MB a month, about US$0.02.
- EventBridge schedules, SSM standard parameters and their reads and writes, the AWS-managed key: no charge.

## What it does not cover

- **The alert function, its schedule, or the alert destination failing.** The self-check lives in the alert
  function. If that function is broken, both schedules are off, the SecureString is missing or wrong, or Telegram
  refuses the bot, nothing is sent and nothing says so: the only trace is the two log groups. There is no second
  channel (no SNS, no email). The cover is the test alert after every deploy and every change of the address, and the
  on-server probe, which uses the same destination but its own copy of the address.
- **AWS us-east-2 as a whole.** The lead engine runs in the same account and region as this check; a failure of the
  region takes both down and nothing is sent. The on-server probe (which also asks the engine) is the cover.
- A dead probe is told 10 to 20 minutes after its last complete run, not at once.
- It says DOWN or SLOW as the on-server probe would say down/red or slow, but not why in that probe's words (no
  "database write failed"): it names the components that are not ok and quotes the start of the answer. Its counting
  differs on purpose: the on-server probe alerts after 2 failures in a row and says "back" at the first good run.
- One failed run in three, for ever, is never told (2 of 5 is the most that pattern reaches).
- It restarts nothing.
- It sees production from one AWS region. A network problem between us-east-2 and the server reads as "down"; a
  problem only visitors elsewhere have is not seen.
- The scheduler and staging checks of `ops/uptime/probe.mjs`, and its stalled-workspace notices, are not repeated here.
- Runs are counted, not minutes, and a run that could not send its message does not count: the first alert comes
  after `FailuresBeforeAlert` failed runs, about that many minutes, a little later if AWS starts a run late.
- The removal of secret-looking text from what an address answered is by shape (a value after `Bearer`, a Telegram
  bot token, a value named token/key/secret/password, long key-like runs). A short secret in an unusual field would
  pass. The health addresses are public and are not meant to answer with secrets in the first place.
