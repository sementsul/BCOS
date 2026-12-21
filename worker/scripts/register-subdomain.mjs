import fs from "node:fs";

const configPath = "C:/Users/PC/AppData/Roaming/xdg.config/.wrangler/config/default.toml";
const config = fs.readFileSync(configPath, "utf8");
const token = (config.match(/oauth_token\s*=\s*"([^"]+)"/) ?? [])[1];
if (!token) {
  console.log("The wrangler config holds no oauth token.");
  process.exit(1);
}
const account = process.argv[2] ?? "8fb0c67ef3f7fbadcdec0c3511e8b549";
const subdomain = process.argv[3] ?? "bcos-chain";

for (const path of ["workers/subdomain", "workers/scripts/subdomain"]) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ subdomain }),
  });
  const text = await response.text();
  console.log(`${path} -> ${response.status} ${text.slice(0, 220)}`);
  if (response.ok) break;
}
