# Off-server uptime check in AWS

Private tracker: GetFoolish/dazl-qa#31 and #32. Approved by the owner on 2026-12-08.

The probe in `ops/uptime` runs on the production server, so it cannot say that the server itself is off. The GitHub
schedule (`.github/workflows/offhost-uptime.yml`) is meant to run every 5 minutes and in practice ran 4 times in 31
hours. This check runs in AWS instead, in the account that hosts the lead engine (us-east-2), once a minute.

**Not deployed by this repository.** Nothing here runs until someone with access to the AWS account runs the deploy
command below.

## What it does

Every minute one Lambda asks three addresses (10 seconds each, TLS verified, redirects not followed):

| check | address (a stack parameter) | healthy means |
| --- | --- | --- |
| app health | `https://dazl.ai/api/health` | 200 with `"ok": true` |
| app deep health | `https://dazl.ai/api/health/deep` | 200, `"ok": true`, and every component in `"checks"` ok |
| lead engine deep health | `https://api.dazl.ai/dazl/health/deep` | the same |

These are the rules of `ops/uptime/probe.mjs`, so both probes agree on what is healthy (a test asks both the same
answers). Anything else is down: another status, a redirect, a page that is not JSON, no answer in 10 seconds.

- **One** email when a check has failed `FailuresBeforeAlert` runs in a row (default 3, so about 3 minutes).
- **One** reminder every `ReminderMinutes` (default 60) while it stays down.
- **One** email when it is healthy again.
- Checks that change in the same minute share one email (the whole server off is one email, not three).

An email says what is down, since when (UTC), what answered (the status and the first 200 characters, with anything
that looks like a token or a key removed) and the address to look at:

```
DOWN: app health (https://dazl.ai/api/health)
Not healthy since 2026-12-08 10:00 UTC (3 checks in a row).
What answered: HTTP 502: "<html> <h1>502 Bad Gateway</h1> </html>"
Look at: https://dazl.ai/api/health
```

The check on the check: two CloudWatch alarms email the same address when the Lambda ends in an error three runs in a
row (this includes "the alert could not be sent"), and when it has not run at all for 10 minutes. Those two emails are
AWS's own alarm format; the first lines carry the description in plain words.

## What is in the stack

`template.yaml`: an EventBridge rule (`rate(1 minute)`), the Lambda (Node.js 22, 128 MB, no dependency), an SNS topic
with the email subscription, one SSM parameter for the state, a log group kept 30 days, two alarms, and a role that
may only publish to that topic, write that log group and read and write that parameter.

State is one standard SSM parameter rather than a DynamoDB table: it costs nothing, is one resource, and one small
JSON value is all there is to keep. It is written only when something changes, so not at all while everything is healthy.

The Lambda's code is `index.js`. The template carries a copy without comments (CloudFormation takes 4096 characters
inline, which is what lets one command deploy it with no bucket). After changing `index.js`:

```
node ops/offhost-aws/embed.mjs
cd web && node --experimental-strip-types --import ./test/helpers/net-fence.ts --test test/offhost-aws-probe-32.test.ts
```

The test fails while the template does not carry the current code.

## Deploy

Needs the AWS CLI signed in to the lead engine's account with rights to create the resources above. Put the real
address in place of `YOU@EXAMPLE.COM` on the command line only: never commit it.

```
aws cloudformation deploy --region us-east-2 --stack-name dazl-offhost-uptime \
  --template-file ops/offhost-aws/template.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides AlertEmail=YOU@EXAMPLE.COM \
  --tags project=dazl component=offhost-uptime
```

Then:

1. **Click the link in the email "AWS Notification - Subscription Confirmation".** Until then nothing is delivered,
   and nothing says so.
2. Send the test alert (below) and see it arrive.
3. Expect, in the first 10 minutes, possibly one alarm email "has not run for 10 minutes" followed by its OK: the
   alarm starts before the first run has been counted.

## Update

The same command. Parameters that are not named keep their values when the stack exists, so `--parameter-overrides`
is only needed for what changes, for example `FailuresBeforeAlert=5` or a new `AlertEmail` (a new address gets a new
confirmation email). An update does not reset the state.

## Test alert

Sends one message "dazl test alert" and checks nothing:

```
aws lambda invoke --region us-east-2 --function-name dazl-offhost-uptime-probe \
  --cli-binary-format raw-in-base64-out --payload '{"test":true}' /dev/stdout
```

It prints `{"test":"sent"}` when SNS took the message. An error there means the alert could not be sent.

To see what each run found: the log group `/aws/lambda/dazl-offhost-uptime-probe` has one line per run.

## Remove

```
aws cloudformation delete-stack --region us-east-2 --stack-name dazl-offhost-uptime
```

That removes everything, the log group and the state included.

## Cost

About US$0.30 to US$0.50 a month at list price in us-east-2, and close to nothing while the account is inside the
free allowances:

- Lambda: 43,200 runs a month at 128 MB, a second or two each: about US$0.10 to US$0.20 (inside the always-free
  allowance of 1 million runs and 400,000 GB-seconds if the account uses little else).
- CloudWatch: two alarms at US$0.10 each; logs about 30 MB a month, about US$0.02.
- EventBridge schedule, SSM standard parameter: no charge. SNS email: the first 1,000 a month are free.

## What it does not cover

- It tells by email only. No Telegram, no phone call, nothing wakes anyone up.
- An unconfirmed or mistyped address: AWS accepts the stack and delivers nothing. Run the test alert after every
  deploy and after changing the address.
- It says a check is down, not why in the on-server probe's words: no RED / SLOW distinction and no "database write
  failed" wording. It names the components that are not ok and quotes the start of the answer.
- It restarts nothing.
- It sees production from one AWS region. A network problem between us-east-2 and the server reads as "down"; a
  problem only visitors elsewhere have is not seen.
- The lead engine runs in the same account and region as this check. A failure of AWS us-east-2 as a whole takes both
  down and nothing is sent; the on-server probe (which also asks the engine) is the cover for that.
- The scheduler and staging checks of `ops/uptime/probe.mjs`, and its stalled-workspace notices, are not repeated here.
- A streak counts runs, and a run that could not send its email does not count: the first alert comes after
  `FailuresBeforeAlert` runs, about that many minutes, a little later if AWS starts a run late.
- The removal of secret-looking text is by shape (a value after `Bearer`, a value named token/key/secret/password,
  long key-like runs). A short secret in an unusual field would pass. The health addresses are public and are not
  meant to answer with secrets in the first place.
