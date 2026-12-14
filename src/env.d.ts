// Optional IBKR Web API secrets. They are not listed under [secrets].required in wrangler.toml
// because a missing required secret fails every deploy, and the live and TESTCONS sets are optional.
interface IbkrWebSecrets {
  IBKR_WEB_DEFAULT_ENV?: string;
  IBKR_CONSUMER_KEY?: string;
  IBKR_ACCESS_TOKEN?: string;
  IBKR_ACCESS_TOKEN_SECRET?: string;
  IBKR_SIGNATURE_KEY?: string;
  IBKR_ENCRYPTION_KEY?: string;
  IBKR_DH_PARAM?: string;
  IBKR_WEB_ACCOUNT_ID?: string;
  IBKR_LIVE_CONSUMER_KEY?: string;
  IBKR_LIVE_ACCESS_TOKEN?: string;
  IBKR_LIVE_ACCESS_TOKEN_SECRET?: string;
  IBKR_LIVE_SIGNATURE_KEY?: string;
  IBKR_LIVE_ENCRYPTION_KEY?: string;
  IBKR_LIVE_DH_PARAM?: string;
  IBKR_LIVE_WEB_ACCOUNT_ID?: string;
  IBKR_TESTCONS_CONSUMER_KEY?: string;
  IBKR_TESTCONS_ACCESS_TOKEN?: string;
  IBKR_TESTCONS_ACCESS_TOKEN_SECRET?: string;
  IBKR_TESTCONS_SIGNATURE_KEY?: string;
  IBKR_TESTCONS_ENCRYPTION_KEY?: string;
  IBKR_TESTCONS_DH_PARAM?: string;
  IBKR_TESTCONS_WEB_ACCOUNT_ID?: string;
}
interface Env extends IbkrWebSecrets {}
declare namespace Cloudflare {
  interface Env extends IbkrWebSecrets {}
}
