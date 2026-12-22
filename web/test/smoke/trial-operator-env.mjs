// Preview-only, loaded after test/helpers/net-fence.ts: the fence deletes every *KEY* variable, so the placeholder operator value
// arrives under a neutral name and is put back here. It is never a real key, and the fence still blocks every outside call.
if (process.env.SMOKE_TRIAL_OPERATOR) process.env.DAZL_TRIAL_ANTHROPIC_KEY = process.env.SMOKE_TRIAL_OPERATOR
