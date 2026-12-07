# Closing port 22 on production without breaking deploys

Refs GetFoolish/dazl-qa#19. Run by an AWS administrator, by hand, once. Nothing in CI runs these commands.

## What this is

The production deploy (`.github/workflows/prod-deploy.yml`) reaches the server by SSH from a GitHub runner whose
address is different on every run. That is why port 22 is open to every address today.

The workflow can now open port 22 for its own runner only:

1. It asks AWS for a short-lived role (GitHub OIDC; no AWS key is stored in GitHub).
2. It removes any rule an older, cancelled run left behind (description `dazl-prod-deploy-run-<run id>`).
3. It adds one rule: TCP 22 from `<runner address>/32`, description `dazl-prod-deploy-run-<this run id>`.
4. It deploys over SSH as before.
5. It removes that rule, whether the deploy passed, failed or was cancelled.

All of this is skipped until the repository variable `PROD_DEPLOY_ROLE_ARN` is set. Until then the workflow runs the
same commands as before. Once it is set, a failure in steps 1 to 3 stops the job before any SSH.

**This path has not yet run against AWS.** The first deploy after step 4 below is its first real run. Do the steps
in order and do not remove the open rule (step 7) before the proof in step 5.

## Which runs may use the role

The deploy job has no GitHub environment and is started by hand (`workflow_dispatch`). For such a job GitHub's token
says `sub = repo:gagan114662/dazl:ref:refs/heads/main` when the run is started from `main`. The trust policy below
accepts exactly that value. So:

- a deploy started from `main` gets the role;
- a deploy started from any other branch, a pull request, a fork or another repository does not, and stops before SSH.

If the deploy job is later given an `environment:`, the token changes to
`repo:gagan114662/dazl:environment:<name>` and the trust policy must be changed to match.

## Steps

### 1. Set the values once in your terminal

Use an administrator profile for the account that holds the production server. The firewall group id is in the
tracker issue; it is the group attached to the production instance.

```bash
export AWS_REGION=us-east-2
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
GROUP=<firewall group id, sg-...>
ROLE=dazl-prod-deploy-ssh
echo "$ACCOUNT $AWS_REGION $GROUP"
```

Check the account already trusts GitHub (it should print one ARN ending in `token.actions.githubusercontent.com`):

```bash
aws iam list-open-id-connect-providers --query "OpenIDConnectProviderList[?ends_with(Arn, 'token.actions.githubusercontent.com')].Arn" --output text
```

If it prints nothing, stop: the provider has to be created first, and that is not part of this page.

Check the repository still uses GitHub's standard `sub` format. This should print `"use_default": true`; if it does
not, stop, because the `sub` value in step 2 would not match:

```bash
gh api repos/gagan114662/dazl/actions/oidc/customization/sub
```

### 2. Create the role with its trust policy

```bash
cat > /tmp/dazl-prod-deploy-ssh-trust.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:gagan114662/dazl:ref:refs/heads/main"
        }
      }
    }
  ]
}
EOF
aws iam create-role --role-name "$ROLE" \
  --description "prod-deploy workflow: open and close port 22 for its own runner" \
  --max-session-duration 3600 \
  --assume-role-policy-document file:///tmp/dazl-prod-deploy-ssh-trust.json
```

### 3. Give the role its permissions

It may add and remove inbound rules on that one group, and list rules. The two list actions cannot be limited to one
group in AWS, so they are allowed on `*`; they change nothing.

```bash
cat > /tmp/dazl-prod-deploy-ssh-permissions.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "OpenAndCloseOnTheProductionGroupOnly",
      "Effect": "Allow",
      "Action": ["ec2:AuthorizeSecurityGroupIngress", "ec2:RevokeSecurityGroupIngress"],
      "Resource": "arn:aws:ec2:${AWS_REGION}:${ACCOUNT}:security-group/${GROUP}"
    },
    {
      "Sid": "ListRules",
      "Effect": "Allow",
      "Action": ["ec2:DescribeSecurityGroups", "ec2:DescribeSecurityGroupRules"],
      "Resource": "*"
    }
  ]
}
EOF
aws iam put-role-policy --role-name "$ROLE" --policy-name open-close-prod-ssh \
  --policy-document file:///tmp/dazl-prod-deploy-ssh-permissions.json
```

### 4. Set the two repository variables

These are variables, not secrets: neither value is secret. Setting the first one is what turns the new path on.

```bash
gh variable set PROD_SSH_GROUP_ID    --repo gagan114662/dazl --body "$GROUP"
gh variable set PROD_DEPLOY_ROLE_ARN --repo gagan114662/dazl --body "arn:aws:iam::${ACCOUNT}:role/${ROLE}"
```

The region defaults to `us-east-2`. Only if the server moves: `gh variable set PROD_AWS_REGION --repo gagan114662/dazl --body <region>`.

To turn the new path off again at any time (the workflow goes back to plain SSH, which needs port 22 reachable):

```bash
gh variable delete PROD_DEPLOY_ROLE_ARN --repo gagan114662/dazl
```

### 5. Prove it with one deploy

Port 22 is still open to everyone at this point, so this deploy cannot be blocked by the firewall; it only proves the
open and close steps work.

1. Run the `prod-deploy` workflow from `main` in the usual way.
2. In the run log, "Open SSH to this runner only" prints a rule id (`sgr-...`) and "Close SSH to this runner" prints
   `closed <address>/32`. If either step is shown as skipped, the variable is not set.
3. List the inbound rules:

   ```bash
   aws ec2 describe-security-group-rules --filters "Name=group-id,Values=$GROUP" --output table \
     --query 'SecurityGroupRules[?IsEgress == `false`].[SecurityGroupRuleId,IpProtocol,FromPort,ToPort,CidrIpv4,CidrIpv6,Description]'
   ```

   Pass: no row has a description starting `dazl-prod-deploy-run-`. A row like that means the close step did not
   work: stop here and report it. (The next deploy would remove it, but find out why first.)

If the open step fails with `AccessDenied` on `AssumeRoleWithWebIdentity`, the trust policy did not match the run:
check the run was started from `main`. If it fails with `UnauthorizedOperation`, the permissions policy does not
cover the group in `PROD_SSH_GROUP_ID`. In both cases nothing was deployed and nothing was opened.

### 6. Keep your own way in

After step 7 nobody reaches port 22 except a running deploy. The scripts in `ops/owner/` and any manual SSH from a
laptop will stop working unless that laptop's address has its own rule. Add one for each fixed address that needs it
(replace the address):

```bash
aws ec2 authorize-security-group-ingress --group-id "$GROUP" \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=<your address>/32,Description=owner-laptop}]'
```

Also check that nothing else reaches the server by SSH from changing addresses (another server on the same group,
a backup job, a second workflow). In this repository only `prod-deploy.yml` does.

### 7. Only now: remove the rule that opens port 22 to everyone

```bash
aws ec2 revoke-security-group-ingress --group-id "$GROUP" --protocol tcp --port 22 --cidr 0.0.0.0/0
```

If the list in step 5 also showed port 22 open to `::/0` (every IPv6 address), remove that too:

```bash
aws ec2 revoke-security-group-ingress --group-id "$GROUP" \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,Ipv6Ranges=[{CidrIpv6=::/0}]'
```

Then run the list from step 5 again (no port 22 row for `0.0.0.0/0` or `::/0`) and run one more deploy. That second
deploy is the real proof: it can only reach the server through the rule it opened for itself.

### 8. If something goes wrong: put the open rule back

This restores exactly what was there before step 7. Deploys work again at once, with or without the variable.

```bash
aws ec2 authorize-security-group-ingress --group-id "$GROUP" --protocol tcp --port 22 --cidr 0.0.0.0/0
```

## What is left open, and for how long

- While a deploy runs, port 22 accepts connections from that one runner address. SSH still needs the deploy key.
- If a run is cancelled or the runner dies before the close step, its `/32` rule stays until the next deploy starts,
  which removes it first. There is no scheduled cleanup. To remove one by hand, take its address from the list in
  step 5 and run `aws ec2 revoke-security-group-ingress --group-id "$GROUP" --protocol tcp --port 22 --cidr <address>/32`.
- The role can add any inbound rule to this one group, not only port 22 from one address; AWS permissions cannot
  express that limit. The workflow text is what limits it, and `.github/scripts/prod-ssh-per-run.test.mjs` pins that
  text. The trust policy accepts any job in this repository that runs on `main` and has the `id-token: write`
  permission; the same test fails CI if any job other than the deploy job has it. So changing what the role is used
  for takes a merged change to `main`.
