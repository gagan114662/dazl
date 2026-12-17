// #2198: ops/aws/launch, the launch infrastructure (RDS PostgreSQL, SSM layout, read-only instance policy, alarms,
// budget) and the production scan worker's unit. Nothing here calls AWS: the template is read as data and held to its
// safety properties, and the two shell scripts run against a stand-in `aws` and stand-in files in a temporary directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type Yaml = {
  Type: new (tag: string, o: { kind: 'scalar' | 'sequence' | 'mapping'; construct: (d: unknown) => unknown }) => unknown
  DEFAULT_SCHEMA: { extend: (types: unknown[]) => unknown }
  load: (s: string, o: { schema: unknown }) => unknown
}
type Node = Record<string, unknown>
type Resource = { Type: string; Condition?: string; DeletionPolicy?: string; UpdateReplacePolicy?: string; Properties: Node }
type Template = { Rules: Node; Parameters: Record<string, Node>; Conditions: Node; Resources: Record<string, Resource>; Outputs: Record<string, Node> }

const yaml = createRequire(import.meta.url)('js-yaml') as Yaml
const dir = fileURLToPath(new URL('../../ops/aws/launch/', import.meta.url))
const source = readFileSync(path.join(dir, 'template.yaml'), 'utf8')
// CloudFormation's short tags, read as the long form they stand for (!Ref x -> {Ref: x}, !Sub s -> {'Fn::Sub': s})
const FNS = ['Ref', 'Sub', 'GetAtt', 'If', 'Equals', 'Not', 'And', 'Or', 'Join', 'Select', 'Split', 'FindInMap', 'Base64', 'GetAZs', 'ImportValue', 'Condition']
const schema = yaml.DEFAULT_SCHEMA.extend(FNS.flatMap(fn => (['scalar', 'sequence', 'mapping'] as const).map(kind =>
  new yaml.Type(`!${fn}`, { kind, construct: d => ({ [fn === 'Ref' || fn === 'Condition' ? fn : `Fn::${fn}`]: fn === 'GetAtt' && typeof d === 'string' ? [d.slice(0, d.indexOf('.')), d.slice(d.indexOf('.') + 1)] : d }) }))))
const t = yaml.load(source, { schema }) as Template
const R = t.Resources
const ofType = (type: string) => Object.entries(R).filter(([, r]) => r.Type === type)
const json = (x: unknown) => JSON.stringify(x)

test('#2198 the template refuses every region but us-east-2 before it creates anything', () => {
  const rule = t.Rules.OnlyUsEast2 as { Assertions: { Assert: unknown }[] }
  assert.deepEqual(rule.Assertions[0].Assert, { 'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-2'] })
  assert.equal((t.Rules.OnlyUsEast2 as Node).RuleCondition, undefined, 'the region rule applies to every stack, unconditionally')
})

test('#2198 the database: PostgreSQL 16, encrypted, private, deletion-protected, 7 days of backups, password kept by RDS', () => {
  const [[name, db], ...more] = ofType('AWS::RDS::DBInstance')
  assert.equal(more.length, 0)
  const p = db.Properties
  assert.equal(db.Condition, 'CreateDb')
  assert.equal(p.Engine, 'postgres')
  assert.equal(t.Parameters.DbEngineMajorVersion.Default, '16')
  assert.deepEqual(t.Parameters.DbEngineMajorVersion.AllowedValues, ['16'])
  assert.deepEqual(p.EngineVersion, { Ref: 'DbEngineMajorVersion' })
  assert.equal(p.StorageEncrypted, true)
  assert.equal(p.PubliclyAccessible, false)
  assert.equal(p.DeletionProtection, true)
  assert.ok((p.BackupRetentionPeriod as number) >= 7)
  assert.equal(p.StorageType, 'gp3')
  assert.equal(p.AllocatedStorage, '20')
  assert.equal(p.MultiAZ, false)
  assert.equal(p.ManageMasterUserPassword, true)
  for (const key of ['MasterUserPassword', 'MasterUserSecret', 'KmsKeyId']) assert.equal(p[key], undefined, `${name} sets ${key}`)
  assert.equal(db.DeletionPolicy, 'Snapshot')
  assert.equal(db.UpdateReplacePolicy, 'Snapshot')
  assert.equal(t.Parameters.DbInstanceClass.Default, 'db.t4g.small')
  // TLS required, written down
  assert.equal((R.DbParameters.Properties.Parameters as Node)['rds.force_ssl'], '1')
  // the subnets and group are the production VPC's, passed in
  assert.deepEqual(R.DbSubnetGroup.Properties.SubnetIds, { Ref: 'DbSubnetIds' })
  assert.deepEqual(R.DbSecurityGroup.Properties.VpcId, { Ref: 'VpcId' })
  // creating it is an explicit decision: no default
  assert.equal(t.Parameters.CreateDatabase.Default, undefined)
})

test('#2198 the database is reachable on 5432 from the production instance group only, and opens nothing outward', () => {
  const p = R.DbSecurityGroup.Properties
  assert.deepEqual(p.SecurityGroupIngress, [{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: { Ref: 'AppSecurityGroupId' }, Description: 'production instance' }])
  assert.deepEqual((p.SecurityGroupEgress as Node[]).map(e => e.CidrIp), ['127.0.0.1/32'])
  assert.equal(ofType('AWS::EC2::SecurityGroupIngress').length, 0, 'no other ingress rule')
  assert.doesNotMatch(json(R), /0\.0\.0\.0\/0|::\/0/)
})

test('#2198 no secret value is in the template, and no paid vendor is provisioned', () => {
  for (const [name, param] of Object.entries(t.Parameters)) {
    assert.notEqual(param.NoEcho, true, `${name}: a secret passed as a parameter would sit in the stack's history`)
    assert.doesNotMatch(String(param.Default ?? ''), /[A-Za-z0-9+/]{32,}|sk-|AKIA|whsec_|sk_live|rk_live/, `${name} default`)
  }
  // CloudFormation cannot make a SecureString; the runbook writes values. The template makes no SSM parameter at all.
  assert.equal(ofType('AWS::SSM::Parameter').length, 0)
  assert.equal(ofType('AWS::SecretsManager::Secret').length, 0, 'the only secret is the one RDS makes and rotates')
  assert.doesNotMatch(source, /AKIA[0-9A-Z]{16}|sk-ant-|whsec_|sk_(live|test)_|-----BEGIN/)
  assert.doesNotMatch(source, /APOLLO|TINYFISH|ZEROBOUNCE|DAZL_PAID_VENDORS/i)
  assert.doesNotMatch(source, /\b\d{12}\b/, 'no account id written in; ${AWS::AccountId} only')
})

test('#2198 the instance may read /dazl/prod/* and the database secret, and nothing else', () => {
  const policy = R.ReadProdSecrets
  assert.equal(policy.Type, 'AWS::IAM::ManagedPolicy')
  const statements = (policy.Properties.PolicyDocument as { Statement: unknown[] }).Statement
  const flat: Node[] = statements.map(s => (s as Node)['Fn::If'] ? ((s as Node)['Fn::If'] as unknown[])[1] as Node : s as Node)
  const actions = flat.flatMap(s => ([] as string[]).concat(s.Action as string | string[]))
  assert.deepEqual(actions.sort(), ['kms:Decrypt', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue', 'ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'])
  assert.ok(actions.every(a => !/Put|Delete|Create|Update|\*/.test(a)), 'read only')
  for (const s of flat) {
    assert.equal(s.Effect, 'Allow')
    assert.notEqual(s.Resource, '*')
    const res = json(s.Resource)
    if (json(s.Action).includes('ssm:')) assert.deepEqual((s.Resource as Node[]).map(r => (r['Fn::Sub'] as string).replace(/^.*:parameter/, '')), ['/dazl/prod', '/dazl/prod/*'])
    if (json(s.Action).includes('secretsmanager:')) assert.equal(res, json({ 'Fn::GetAtt': ['Database', 'MasterUserSecret.SecretArn'] }))
    if (s.Action === 'kms:Decrypt') assert.match(json(s.Condition), /ssm\.\$\{AWS::Region\}\.amazonaws\.com.*alias\/aws\/ssm/)
  }
  // the secret statement exists only with the database
  assert.equal(((statements[2] as Node)['Fn::If'] as unknown[])[0], 'CreateDb')
  // attached to the role this stack makes, or to the instance's existing one
  assert.deepEqual(policy.Properties.Roles, [{ 'Fn::If': ['CreateRole', { Ref: 'InstanceRole' }, { Ref: 'ExistingInstanceRoleName' }] }])
  assert.deepEqual(R.InstanceRole.Properties.Policies, undefined, 'the role carries nothing but this policy')
})

test('#2198 alarms: the instance (status, CPU, credits) and the database (CPU, storage, connections, memory), each with the chosen destination', () => {
  const alarms = Object.fromEntries(ofType('AWS::CloudWatch::Alarm').map(([, r]) => [`${r.Properties.Namespace} ${r.Properties.MetricName}`, r]))
  assert.deepEqual(Object.keys(alarms).sort(), ['AWS/EC2 CPUCreditBalance', 'AWS/EC2 CPUUtilization', 'AWS/EC2 StatusCheckFailed', 'AWS/RDS CPUUtilization', 'AWS/RDS DatabaseConnections', 'AWS/RDS FreeStorageSpace', 'AWS/RDS FreeableMemory'])
  // a stopped box sends no data: that must alarm (the 2026-12-13 outage was a stopped box)
  assert.equal(alarms['AWS/EC2 StatusCheckFailed'].Properties.TreatMissingData, 'breaching')
  const action = { 'Fn::If': ['AlarmsOn', [{ 'Fn::If': ['AlarmsBySns', { Ref: 'AlarmTopic' }, { 'Fn::GetAtt': ['AlarmRelay', 'Arn'] }] }], { Ref: 'AWS::NoValue' }] }
  for (const [key, a] of Object.entries(alarms)) {
    assert.deepEqual(a.Properties.AlarmActions, action, key)
    assert.deepEqual(a.Properties.OKActions, action, key)
    assert.match((a.Properties.AlarmName as Node)['Fn::Sub'] as string, /^\$\{AWS::StackName\}-/, `${key}: the relay may be called by <stack>-* alarms only`)
    if (key.startsWith('AWS/RDS')) assert.equal(a.Condition, 'CreateDb', key)
  }
  // the relay may be invoked by this stack's alarms only, and may invoke only the off-server alert function
  assert.equal(R.AlarmRelayMayRun.Properties.Principal, 'lambda.alarms.cloudwatch.amazonaws.com')
  assert.match(json(R.AlarmRelayMayRun.Properties.SourceArn), /alarm:\$\{AWS::StackName\}-\*/)
  assert.deepEqual(R.AlarmRelayMayRun.Properties.SourceAccount, { Ref: 'AWS::AccountId' })
  assert.match(json(R.AlarmRelayRole.Properties.Policies), /function:\$\{OffhostAlertFunctionName\}/)
  assert.equal(t.Parameters.AlarmDestination.Default, undefined, 'SNS may be refused by the organisation: an explicit choice')
})

test('#2198 the alarm relay turns a CloudWatch alarm into the text the off-server alert function sends', () => {
  const code = (R.AlarmRelay.Properties.Code as { ZipFile: string }).ZipFile
  assert.ok(code.length < 4096, 'inline code limit')
  const tmp = mkdtempSync(path.join(tmpdir(), 'relay-'))
  try {
    writeFileSync(path.join(tmp, 'relay.js'), code.replace("require('@aws-sdk/client-lambda')", '{}'))
    const relay = createRequire(import.meta.url)(path.join(tmp, 'relay.js')) as { text: (e: unknown) => string }
    const text = relay.text({ region: 'us-east-2', alarmData: { alarmName: 'dazl-launch-ec2-status-check', state: { value: 'ALARM', reason: 'Threshold Crossed:\n 2 out of 3' }, previousState: { value: 'OK' } } })
    assert.equal(text, 'dazl AWS ALARM: dazl-launch-ec2-status-check (OK -> ALARM)\nThreshold Crossed: 2 out of 3\nChecked by CloudWatch in us-east-2.')
    assert.match(relay.text({}), /^dazl AWS changed: an alarm/)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('#2198 the budget counts gross cost (credits not subtracted) against at most the approved US$100', () => {
  const b = R.MonthlyBudget
  assert.equal(b.Condition, 'BudgetOn')
  const budget = b.Properties.Budget as { TimeUnit: string; BudgetType: string; CostTypes: Node; BudgetLimit: Node }
  assert.equal(budget.TimeUnit, 'MONTHLY')
  assert.equal(budget.BudgetType, 'COST')
  assert.equal(budget.CostTypes.IncludeCredit, false)
  assert.equal(t.Parameters.MonthlyBudgetUsd.MaxValue, 100)
  assert.equal(t.Parameters.MonthlyBudgetUsd.Default, 100)
  const subs = (b.Properties.NotificationsWithSubscribers as { Subscribers: Node[] }[]).flatMap(n => n.Subscribers)
  assert.ok(subs.length >= 2 && subs.every(s => s.SubscriptionType === 'EMAIL'), 'email, no SNS needed')
})

test('#2198 every reference in the template names something that exists', () => {
  const names = new Set([...Object.keys(R), ...Object.keys(t.Parameters), 'AWS::Region', 'AWS::AccountId', 'AWS::Partition', 'AWS::StackName', 'AWS::NoValue'])
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return }
    if (!x || typeof x !== 'object') return
    for (const [k, v] of Object.entries(x)) {
      if (k === 'Ref') assert.ok(names.has(v as string), `Ref ${v}`)
      if (k === 'Fn::GetAtt') assert.ok((v as string[])[0] in R, `GetAtt ${v}`)
      if (k === 'Fn::If' || (k === 'Condition' && typeof v === 'string')) assert.ok(((k === 'Fn::If' ? (v as string[])[0] : v) as string) in t.Conditions, `condition ${v}`)
      if (k === 'Fn::Sub') for (const [, ref] of String(v).matchAll(/\$\{([^}!]+)\}/g)) assert.ok(names.has(ref.split('.')[0]), `Sub \${${ref}}`)
      walk(v)
    }
  }
  walk(R); walk(t.Outputs)
})

// ---- ssm-env.sh, against a stand-in aws that records its arguments and the files it is handed ----
function fakeAws(root: string): string {
  const bin = path.join(root, 'bin'); mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(bin, 'aws'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${root}/argv.log"
for a in "$@"; do case "$a" in file://*) f=\${a#file://}; stat -c '%a' "$f" >> "${root}/modes.log"; cat "$f" >> "${root}/inputs.log"; echo >> "${root}/inputs.log" ;; esac; done
case "$*" in *get-parameters-by-path*) printf '%s' '[["/dazl/prod/env/DAZL_MASTER_KEY","c2VjcmV0IHdpdGggJ3F1b3Rlcycgb2Y="],["/dazl/prod/env/PUBLIC_BASE_URL","https://dazl.ai"]]' ;; esac
`)
  chmodSync(path.join(bin, 'aws'), 0o755)
  return bin
}
const ENV_FILE = [
  "DAZL_MASTER_KEY='c2VjcmV0IHdpdGggJ3F1b3Rlcycgb2Y='",
  'ANTHROPIC_API_KEY=sk-ant-test-0000000000000000',
  "SYSTEM_MAIL_FROM='dazl <hello@dazl.ai>'",
  'APOLLO_API_KEY=apollo-value-must-not-leave',
  'TINYFISH_API_KEY=tinyfish-value-must-not-leave',
  'ZEROBOUNCE_API_KEY=zb-value-must-not-leave',
  'DAZL_PAID_VENDORS=apollo,tinyfish',
  'PORT=3181',
  'DAZL_RELEASE=/home/ubuntu/dazl-0123abcd-prod',
  'EMPTY_ONE=',
  '# a comment',
  '',
].join('\n')
function ssmEnv(root: string, args: string[], input?: string) {
  return spawnSync('bash', [path.join(dir, 'ssm-env.sh'), ...args], { input, encoding: 'utf8', env: { PATH: `${fakeAws(root)}:${process.env.PATH}`, HOME: root } as unknown as NodeJS.ProcessEnv })
}

test('#2198 ssm-env push: every setting as a SecureString under /dazl/prod/env, paid vendors and per-process keys never, no value on a command line or the terminal', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ssm-env-'))
  try {
    const r = ssmEnv(root, ['push', '--from', '-'], ENV_FILE)
    assert.equal(r.status, 0, r.stderr)
    const out = r.stdout + r.stderr
    for (const secret of ['c2VjcmV0', 'sk-ant-test', 'hello@dazl.ai', 'must-not-leave']) assert.ok(!out.includes(secret), `the terminal shows ${secret}`)
    assert.match(out, /push \/dazl\/prod\/env\/DAZL_MASTER_KEY/)
    assert.match(out, /skip APOLLO_API_KEY \(paid vendor/)
    assert.match(out, /skip DAZL_PAID_VENDORS \(paid vendor/)
    assert.match(out, /skip PORT \(per-process/)
    assert.match(out, /skip EMPTY_ONE \(empty\)/)
    const argv = readFileSync(path.join(root, 'argv.log'), 'utf8')
    assert.equal(argv.trim().split('\n').length, 3, 'three parameters written')
    for (const secret of ['c2VjcmV0', 'sk-ant-test', 'hello@dazl.ai', 'must-not-leave']) assert.ok(!argv.includes(secret), `a command line carries ${secret}`)
    assert.ok(argv.split('\n').filter(Boolean).every(l => l.startsWith('ssm put-parameter --region us-east-2 --cli-input-json file://')))
    assert.deepEqual([...new Set(readFileSync(path.join(root, 'modes.log'), 'utf8').trim().split('\n'))], ['600'])
    const inputs = readFileSync(path.join(root, 'inputs.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Node)
    assert.deepEqual(inputs.map(i => i.Name).sort(), ['/dazl/prod/env/ANTHROPIC_API_KEY', '/dazl/prod/env/DAZL_MASTER_KEY', '/dazl/prod/env/SYSTEM_MAIL_FROM'])
    assert.ok(inputs.every(i => i.Type === 'SecureString' && i.Overwrite === true && i.KeyId === undefined), 'SecureString with the default aws/ssm key')
    assert.equal(inputs.find(i => i.Name === '/dazl/prod/env/SYSTEM_MAIL_FROM')!.Value, 'dazl <hello@dazl.ai>', 'shell quoting read as data')
    assert.ok(!readFileSync(path.join(root, 'inputs.log'), 'utf8').includes('must-not-leave'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#2198 ssm-env push --dry-run calls nothing; a line that is not KEY=value data pushes nothing; the prefix stays under /dazl/prod', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ssm-env-'))
  try {
    const dry = ssmEnv(root, ['push', '--from', '-', '--dry-run'], ENV_FILE)
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /DRY RUN: 3 parameters would be written/)
    assert.equal(existsSync(path.join(root, 'argv.log')), false)
    const bad = ssmEnv(root, ['push', '--from', '-'], "GOOD=1\nnot an assignment\n")
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /refused: line 2 is not KEY=value/)
    assert.equal(existsSync(path.join(root, 'argv.log')), false)
    const twice = ssmEnv(root, ['push', '--from', '-'], 'A=1\nA=2\n')
    assert.equal(twice.status, 1)
    assert.equal(ssmEnv(root, ['push', '--from', '-', '--prefix', '/dazl/other'], 'A=1\n').status, 2)
    assert.equal(ssmEnv(root, ['push', '--from', '-', '--region', 'us-east-1'], 'A=1\n').status, 2)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#2198 ssm-env pull writes a NEW mode-600 env file the app can load, and never overwrites one', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ssm-env-'))
  try {
    const to = path.join(root, 'restored.env')
    const r = ssmEnv(root, ['pull', '--to', to])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!(r.stdout + r.stderr).includes('c2VjcmV0'), 'the terminal shows a value')
    assert.equal(statSync(to).mode & 0o777, 0o600)
    const back = spawnSync('bash', ['-c', 'set -a; . "$1"; printf "%s|%s" "$DAZL_MASTER_KEY" "$PUBLIC_BASE_URL"', '_', to], { encoding: 'utf8' })
    assert.equal(back.stdout, "c2VjcmV0IHdpdGggJ3F1b3Rlcycgb2Y=|https://dazl.ai")
    const again = ssmEnv(root, ['pull', '--to', to])
    assert.equal(again.status, 2)
    assert.match(again.stderr, /exists/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// ---- run-scan-worker.sh --resolve, against a stand-in Caddyfile, port conf and release ----
function release(root: string, env: string): { dir: string; envs: Record<string, string> } {
  const rel = path.join(root, 'home', 'dazl-0123abcd-prod')
  mkdirSync(path.join(rel, 'web', 'scripts'), { recursive: true }); mkdirSync(path.join(rel, 'web', 'lib', 'scan'), { recursive: true })
  writeFileSync(path.join(rel, 'web', 'scripts', 'scan-worker.mts'), '')
  writeFileSync(path.join(rel, 'web', 'lib', 'scan', 'worker.ts'), '')
  writeFileSync(path.join(rel, '.release.env'), env)
  writeFileSync(path.join(root, 'Caddyfile'), "# reverse_proxy localhost:3999\ndazl.ai, www.dazl.ai {\n\tencode gzip\n\treverse_proxy localhost:3181\n}\nstaging.dazl.ai {\n\treverse_proxy localhost:3201\n}\n")
  mkdirSync(path.join(root, 'ports'))
  writeFileSync(path.join(root, 'ports', '3181.conf'), `DAZL_RELEASE=${rel}\n`)
  return { dir: rel, envs: { PATH: process.env.PATH!, PROD_CADDYFILE: path.join(root, 'Caddyfile'), PROD_PORTCONF_DIR: path.join(root, 'ports'), SCAN_WORKER_RESOLVED: path.join(root, 'worker.env') } }
}
const resolve = (envs: Record<string, string>) => spawnSync('bash', [path.join(dir, 'run-scan-worker.sh'), '--resolve'], { encoding: 'utf8', env: envs as unknown as NodeJS.ProcessEnv })

test('#2198 run-scan-worker --resolve finds the live release the way deploy-prod.sh does and records it for the app user', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'scan-worker-'))
  try {
    const { dir: rel, envs } = release(root, "DB_PATH='/home/ubuntu/dazl-data/dazl-pr16.db'\nDAZL_SCAN_SHARED_QUEUE='1'\n")
    const r = resolve(envs)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(envs.SCAN_WORKER_RESOLVED, 'utf8'), `DAZL_RELEASE=${rel}\nDAZL_LIVE_PORT=3181\n`)
    assert.equal(statSync(envs.SCAN_WORKER_RESOLVED).mode & 0o777, 0o644)
    assert.deepEqual(readdirSync(root).filter(f => f.startsWith('worker.env.')), [], 'no temporary file left')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#2198 run-scan-worker --resolve skips the unit (exit 1) unless the shared queue is on and the store is the SQLite file', () => {
  for (const [env, why] of [
    ["DB_PATH='/x.db'\n", /DAZL_SCAN_SHARED_QUEUE is not 1/],
    ["DAZL_SCAN_SHARED_QUEUE='true'\n", /DAZL_SCAN_SHARED_QUEUE is not 1/],
    ["DAZL_SCAN_SHARED_QUEUE=1\nDATABASE_URL='postgres://u:p@h/dazl'\n", /DATABASE_URL is set/],
  ] as const) {
    const root = mkdtempSync(path.join(tmpdir(), 'scan-worker-'))
    try {
      const { envs } = release(root, env)
      const r = resolve(envs)
      assert.equal(r.status, 1, env)
      assert.match(r.stderr, why)
      assert.ok(!r.stderr.includes('u:p@'), 'the database address is never printed')
      assert.equal(existsSync(envs.SCAN_WORKER_RESOLVED), false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('#2198 run-scan-worker --resolve refuses (exit 2) a Caddyfile with no live port, a port with no release, a release with no worker', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'scan-worker-'))
  try {
    const { dir: rel, envs } = release(root, 'DAZL_SCAN_SHARED_QUEUE=1\n')
    rmSync(path.join(rel, 'web', 'scripts', 'scan-worker.mts'))
    assert.equal(resolve(envs).status, 2)
    rmSync(path.join(root, 'ports', '3181.conf'))
    assert.match(resolve(envs).stderr, /no .*3181\.conf/)
    writeFileSync(envs.PROD_CADDYFILE, 'dazl.ai, www.dazl.ai {\n\trespond "down"\n}\n')
    assert.match(resolve(envs).stderr, /names no reverse_proxy/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('#2198 the worker unit: app user, root only for the lookup, a memory cap, the existing worker entrypoint', () => {
  const unit = readFileSync(path.join(dir, 'dazl-scan-worker.service'), 'utf8')
  assert.match(unit, /^User=ubuntu$/m)
  assert.match(unit, /^ExecCondition=\+\/usr\/local\/lib\/dazl-prod\/run-scan-worker\.sh --resolve$/m)
  assert.match(unit, /^ExecStart=\/usr\/local\/lib\/dazl-prod\/run-scan-worker\.sh$/m)
  assert.match(unit, /^MemoryMax=\d+M$/m)
  assert.match(unit, /^SuccessExitStatus=143$/m)
  const script = readFileSync(path.join(dir, 'run-scan-worker.sh'), 'utf8')
  assert.match(script, /exec node --experimental-strip-types --no-warnings --max-old-space-size=\S+ scripts\/scan-worker\.mts$/m)
  assert.ok(existsSync(fileURLToPath(new URL('../scripts/scan-worker.mts', import.meta.url))), 'the entrypoint the unit runs exists')
})
