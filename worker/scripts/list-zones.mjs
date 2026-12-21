import fs from "node:fs";

const configPath = "C:/Users/PC/AppData/Roaming/xdg.config/.wrangler/config/default.toml";
const config = fs.readFileSync(configPath, "utf8");
const token = (config.match(/oauth_token\s*=\s*"([^"]+)"/) ?? [])[1];
if (!token) {
  console.log("The wrangler config holds no oauth token.");
  process.exit(1);
}
const headers = { authorization: `Bearer ${token}` };

const zones = await fetch("https://api.cloudflare.com/client/v4/zones", { headers });
const zonePayload = await zones.json();
console.log(
  "zones:",
  zonePayload.result?.map((zone) => `${zone.name} [${zone.id}]`).join(", ") || "none",
);

const subdomain = await fetch(
  "https://api.cloudflare.com/client/v4/accounts/8fb0c67ef3f7fbadcdec0c3511e8b549/workers/subdomain",
  { headers },
);
const subdomainPayload = await subdomain.json();
console.log("workers.dev subdomain:", JSON.stringify(subdomainPayload.result ?? subdomainPayload.errors));

const routes = await fetch(
  "https://api.cloudflare.com/client/v4/accounts/8fb0c67ef3f7fbadcdec0c3511e8b549/workers/routes",
  { headers },
);
const routePayload = await routes.json();
console.log("routes:", JSON.stringify(routePayload.result ?? routePayload.errors).slice(0, 400));
