// Refs GetFoolish/dazl-qa#19: a job that reaches production by SSH opens port 22 to its own runner address for the
// length of the run, and only when the repository variable PROD_DEPLOY_ROLE_ARN is set. ops/aws/prod-deploy-ssh-role.md.
// Run: node --test .github/scripts/prod-ssh-per-run.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const dir = fileURLToPath(new URL('../workflows/', import.meta.url))
const workflows = readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).map(f => ({ file: f, text: readFileSync(path.join(dir, f), 'utf8') }))
// Every job of every workflow, as { file, name, body, steps }.
const jobs = workflows.flatMap(({ file, text }) => {
  const at = text.search(/^jobs:\n/m)
  if (at < 0) return []
  return text.slice(at).split(/^(?= {2}[\w-]+:\n)/m).slice(1).map(chunk => {
    const name = chunk.match(/^ {2}([\w-]+):/)[1]
    return { file, name, body: chunk, steps: chunk.split(/^(?= {6}- )/m).slice(1) }
  })
})
const sshJobs = jobs.filter(j => /secrets\.PROD_SSH_KEY|\bssh -i /.test(j.body))
const GATE = "vars.PROD_DEPLOY_ROLE_ARN != ''"
const stepIf = step => (step.match(/^ {8}if: (.+)$/m) || [])[1]
const indexOf = (job, re, what) => {
  const i = job.steps.findIndex(s => re.test(s))
  assert.ok(i >= 0, `${job.file} ${job.name}: ${what} missing`)
  return i
}

test('the production deploy job is found as an SSH job', () => {
  assert.deepEqual(sshJobs.map(j => `${j.file}:${j.name}`), ['prod-deploy.yml:deploy'])
})

test('opening is gated on the variable and happens before the first SSH command', () => {
  for (const job of sshJobs) {
    const creds = indexOf(job, /uses: aws-actions\/configure-aws-credentials@/, 'credentials step')
    const open = indexOf(job, /authorize-security-group-ingress/, 'open step')
    const firstSsh = indexOf(job, /^ {8}run: .*\bssh -i |^ {10}ssh -i /m, 'ssh command')
    assert.ok(creds < open && open < firstSsh, `${job.name}: assume role, then open, then ssh`)
    assert.equal(stepIf(job.steps[creds]), GATE, 'credentials step runs only when the variable is set')
    assert.equal(stepIf(job.steps[open]), GATE, 'open step runs only when the variable is set')
    assert.match(job.steps[creds], /uses: aws-actions\/configure-aws-credentials@[0-9a-f]{40} # v\d/, 'action pinned to a full commit')
    assert.ok(job.steps[creds].includes('role-to-assume: ${{ vars.PROD_DEPLOY_ROLE_ARN }}'))
    assert.ok(job.steps[open].includes('GROUP: ${{ vars.PROD_SSH_GROUP_ID }}'), 'group comes from the repository variable')
    assert.match(job.steps[open], /set -euo pipefail/, 'a failed open stops the job before ssh')
    assert.ok(!/continue-on-error/.test(job.body), 'nothing in the job is allowed to fail quietly')
  }
})

test('only the runner address is ever authorised, with the run id in the description', () => {
  for (const { file, text } of workflows) assert.ok(!text.includes('0.0.0.0/0'), `${file} never names the whole internet`)
  const calls = workflows.flatMap(w => w.text.match(/^.*authorize-security-group-ingress.*$/gm) || [])
  assert.equal(calls.length, sshJobs.length, 'one authorise call per SSH job, nowhere else')
  for (const job of sshJobs) {
    const open = job.steps[indexOf(job, /authorize-security-group-ingress/, 'open step')]
    assert.ok(open.includes('IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$ip/32,Description=$MARK$RUN_ID}]'))
    assert.ok(open.includes('RUN_ID: ${{ github.run_id }}'))
    assert.ok(open.includes('[[ $ip =~ ^[0-9]{1,3}(\\.[0-9]{1,3}){3}$ ]]'), 'the address is checked to be one IPv4 address')
    assert.ok(!/CidrIpv6|Ipv6Ranges/.test(job.body))
  }
})

test('the open step first removes what an older run left behind', () => {
  for (const job of sshJobs) {
    const open = job.steps[indexOf(job, /authorize-security-group-ingress/, 'open step')]
    const sweep = open.indexOf('revoke-security-group-ingress')
    assert.ok(sweep >= 0 && sweep < open.indexOf('authorize-security-group-ingress'), 'leftovers go before the new rule')
    assert.ok(open.includes("starts_with(Description || '', '$MARK') && CidrIpv4 != null"), 'only rules carrying this workflow\'s prefix')
    assert.ok(open.includes('[ "$old" -le "$RUN_ID" ]'), 'only rules from this run id or older')
  }
})

test('closing always runs, after the last SSH command, and removes only this run\'s rule', () => {
  for (const job of sshJobs) {
    const close = indexOf(job, /^ {6}- name: Close SSH/, 'close step')
    const lastSsh = job.steps.length - 1 - [...job.steps].reverse().findIndex(s => /^ {8}run: .*\bssh -i |^ {10}ssh -i /m.test(s))
    assert.ok(close > lastSsh, 'close comes after the last ssh command')
    assert.equal(stepIf(job.steps[close]), `always() && ${GATE}`)
    assert.ok(job.steps[close].includes("Description == '$MARK$RUN_ID' && CidrIpv4 != null"), 'matches this run\'s description exactly')
    assert.match(job.steps[close], /NotFound/, 'a rule that is already gone is not an error')
    assert.ok(!job.steps[close].includes('authorize-security-group-ingress'))
  }
})

test('id-token: write is granted to the SSH jobs and to nothing else', () => {
  for (const { file, text } of workflows) {
    const top = text.slice(0, Math.max(0, text.search(/^jobs:\n/m)))
    assert.ok(!/id-token/.test(top), `${file}: no workflow-wide id-token permission`)
  }
  for (const { file, text } of workflows) {
    assert.ok(!/write-all/.test(text), `${file}: no write-all, which would include id-token`)
    const inSsh = sshJobs.filter(j => j.file === file).reduce((n, j) => n + (j.body.match(/id-token/g) || []).length, 0)
    assert.equal((text.match(/id-token/g) || []).length, inSsh, `${file}: id-token is named only inside an SSH job`)
  }
  for (const job of jobs) {
    const has = /^ {6}id-token: write$/m.test(job.body)
    const ssh = sshJobs.includes(job)
    assert.equal(has, ssh, `${job.file} ${job.name}: id-token: write ${ssh ? 'needed' : 'not allowed'}`)
    if (ssh) for (const keep of ['contents: read', 'statuses: read']) assert.ok(job.body.includes(`      ${keep}\n`), `job keeps ${keep}`)
  }
})

test('the SSH steps themselves are unchanged and unconditional', () => {
  const wf = workflows.find(w => w.file === 'prod-deploy.yml').text
  assert.ok(wf.includes('        run: ssh -i ~/.ssh/id_deploy -o BatchMode=yes "$U@$H" "$CMD $SHA --checks=$MANIFEST --attempt=$ATTEMPT"\n'))
  assert.ok(wf.includes("          printf '%s\\n' \"$K\" > ~/.ssh/id_deploy && chmod 600 ~/.ssh/id_deploy\n"))
  for (const job of sshJobs) for (const s of job.steps) {
    if (/Open SSH|Close SSH|configure-aws-credentials/.test(s)) continue
    assert.equal(stepIf(s), undefined, 'no existing step became conditional')
  }
})
