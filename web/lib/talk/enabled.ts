// #2591 row 4 (chat and voice): Home's conversation and POST /api/talk stay off until their live check passes. Read on
// each request, so turning it on or off is a restart with DAZL_TALK_ENABLED=1 set or unset, never a rebuild.
export const talkEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.DAZL_TALK_ENABLED === '1'
