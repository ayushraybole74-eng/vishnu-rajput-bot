const http = require("node:http");
const { Client, GatewayIntentBits } = require("discord.js");

const token = process.env.DISCORD_BOT_TOKEN;
const port = process.env.PORT || 3000;

if (!token) {
  console.error("DISCORD_BOT_TOKEN is missing!");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers
  ]
});

client.once("ready", () => {
  console.log(`Vishnu Rajput Bot online: ${client.user.tag}`);
});

client.on("error", console.error);

client.login(token).catch(error => {
  console.error("Bot login failed:", error);
  process.exit(1);
});

http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      status: "online",
      botReady: client.isReady()
    }));
  }

  res.writeHead(200);
  res.end("Vishnu Rajput Bot");
}).listen(port, "0.0.0.0", () => {
  console.log(`Health server running on port ${port}`);
});
