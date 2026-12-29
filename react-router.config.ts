import type { Config } from "@react-router/dev/config";

const appUrl = process.env.SHOPIFY_APP_URL || process.env.HOST;

export default {
  // A tunnel or a proxy receives HTTPS and calls the server over HTTP, so React Router
  // sees another origin and refuses every form. Only the address of the app is allowed.
  allowedActionOrigins: appUrl ? [new URL(appUrl).host] : [],
} satisfies Config;
