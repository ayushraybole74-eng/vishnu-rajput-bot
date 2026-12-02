require("dotenv").config();

const express = require("express");
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder
} = require("discord.js");

const token = process.env.DISCORD_BOT_TOKEN;
const port = Number(process.env.PORT || 3000);
const dashboardUrl = (process.env.DASHBOARD_SYNC_URL || "").replace(/\/+$/, "");
const syncSecret = process.env.BOT_SYNC_SECRET;

if (!token) {
  console.error("DISCORD_BOT_TOKEN is missing!");
  process.exit(1);
}
if (!dashboardUrl || !syncSecret) {
  console.error("DASHBOARD_SYNC_URL and BOT_SYNC_SECRET must be configured.");
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: "100kb" }));

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
});
let settingsCache = {};

function requireSyncSecret(req, res, next) {
  const a = Buffer.from(String(req.get("x-bot-sync-secret") || ""));
  const b = Buffer.from(String(syncSecret));
  if (a.length !== b.length || !require("node:crypto").timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}
function getSettings(guildId) {
  return settingsCache[guildId] || {
    welcomeEnabled: false,
    welcomeChannelId: "",
    welcomeMessage: "Welcome {user} to **{server}**! You are member #{count}.",
    welcomeEmbed: true,
    automodEnabled: false,
    automodInvites: false,
    automodLinks: false,
    automodSpam: false,
    automodMentions: false, automodCaps: false, automodRepeat: false, automodWords: [], automodRules: {}, joinRoleIds: [], joinWaitScreening: true, joinDelayEnabled: false, joinDelaySeconds: 10,
    goodbyeEnabled: false, goodbyeChannelId: "", goodbyeMessage: "Goodbye {user}. We hope to see you again!", goodbyeEmbed: true,
    autorolesEnabled: false, autoroleIds: []
  };
}
async function syncSettings() {
  try {
    const response = await fetch(dashboardUrl + "/internal/settings", {
      headers: { "x-bot-sync-secret": syncSecret }
    });
    if (!response.ok) throw new Error(`Dashboard settings returned ${response.status}`);
    const data = await response.json();
    settingsCache = data && typeof data === "object" ? data : {};
  } catch (error) {
    console.error("Settings sync failed:", error.message);
  }
}
function renderMessage(template, guild, userId) {
  return String(template || "")
    .replaceAll("{user}", userId ? `<@${userId}>` : "a new member")
    .replaceAll("{server}", guild.name)
    .replaceAll("{count}", String(guild.memberCount));
}
async function sendWelcome(channel, guild, settings, userId, isTest = false) {
  const message = renderMessage(settings.welcomeMessage, guild, userId);
  if (settings.welcomeEmbed) {
    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle(isTest ? "Welcome preview" : "Welcome!")
      .setDescription(message)
      .setTimestamp();
    if (userId) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) embed.setThumbnail(member.user.displayAvatarURL({ size: 256 }));
    }
    embed.setFooter({ text: guild.name });
    await channel.send({ embeds: [embed] });
  } else {
    await channel.send({ content: message });
  }
}

client.once("ready", () => {
  console.log(`Vishnu Rajput Bot online: ${client.user.tag}`);
  syncSettings();
  setInterval(syncSettings, 15000);
});
client.on("guildMemberAdd", async member => {
  try { const s=getSettings(member.guild.id); const me=member.guild.members.me || await member.guild.members.fetchMe(); if(s.autorolesEnabled && Array.isArray(s.autoroleIds)) { for(const roleId of s.autoroleIds) { const role=member.guild.roles.cache.get(roleId); if(role && role.position < me.roles.highest.position) await member.roles.add(role).catch(e=>console.warn("Auto role failed:",e.message)); } } } catch(e) { console.error("Auto Roles error:",e); }
  try {
    const settings = getSettings(member.guild.id);
    if (!settings.welcomeEnabled || !settings.welcomeChannelId) return;
    const channel = await member.guild.channels.fetch(settings.welcomeChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    await sendWelcome(channel, member.guild, settings, member.id, false);
  } catch (error) {
    console.error("Welcome event error:", error);
  }
});

client.on("guildMemberRemove", async member => {
  try {
    const settings = getSettings(member.guild.id);
    if (!settings.goodbyeEnabled || !settings.goodbyeChannelId) return;
    const channel = await member.guild.channels.fetch(settings.goodbyeChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    const content = renderMessage(settings.goodbyeMessage, member.guild, member.id);
    if (settings.goodbyeEmbed) {
      const embed = new EmbedBuilder().setColor(0x5865F2).setTitle("Goodbye!").setDescription(content).setTimestamp().setFooter({ text: member.guild.name });
      await channel.send({ embeds: [embed] });
    } else {
      await channel.send({ content });
    }
  } catch (error) {
    console.error("Goodbye event error:", error);
  }
});

const recentMessages = new Map();
function automodReason(message, settings) {
  const content = message.content || "";
  if (settings.automodInvites && /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)[\w-]+/i.test(content)) return "Discord invite link";
  if (settings.automodLinks && /https?:\/\/|www\./i.test(content)) return "external link";
  if (settings.automodMentions && message.mentions.users.size > 5) return "excessive mentions";
  if (settings.automodCaps && content.length >= 12 && content.replace(/[^A-Z]/g,"").length / Math.max(1,content.replace(/[^A-Za-z]/g,"").length) > 0.75) return "excessive caps";
  if (Array.isArray(settings.automodWords) && settings.automodWords.some(word=>word && content.toLowerCase().includes(String(word).toLowerCase()))) return "blocked word";
  if (settings.automodRepeat) {const key=message.guild.id+":"+message.author.id+":repeat";const now=Date.now();const entry=recentMessages.get(key)||[];const recent=entry.filter(x=>now-x.time<15000);recent.push({time:now,content:content.toLowerCase()});recentMessages.set(key,recent);if(recent.filter(x=>x.content===content.toLowerCase()).length>=3)return "repeated message";}
  if (settings.automodSpam) {
    const key = message.guild.id + ":" + message.author.id;
    const now = Date.now();
    const recent = (recentMessages.get(key) || []).filter(time => now - time < 8000);
    recent.push(now);
    recentMessages.set(key, recent);
    if (recent.length >= 5) return "rapid messages";
  }
  return null;
}
client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot || message.webhookId || !message.content) return;
  const settings = getSettings(message.guild.id);
  if (!settings.automodEnabled) return;
  const reason = automodReason(message, settings);
  if (!reason) return;
  try {
    const me = message.guild.members.me || await message.guild.members.fetchMe();
    if (!me.permissionsIn(message.channel).has("ManageMessages")) {
      console.warn("AutoMod needs Manage Messages permission in #" + message.channel.name);
      return;
    }
    await message.delete();
    console.log("AutoMod removed " + reason + " in " + message.guild.name);
  } catch (error) {
    console.error("AutoMod action failed:", error.message);
  }
});

client.on("error", error => console.error("Discord client error:", error));

app.get("/health", (req, res) => {
  res.json({ status: "online", botReady: client.isReady() });
});
app.get("/", (req, res) => res.send("Vishnu Rajput Bot"));
app.get("/internal/guilds", requireSyncSecret, (req, res) => {
  res.json({
    guilds: client.guilds.cache.map(g => ({ id: g.id, name: g.name, icon: g.icon }))
  });
});
app.get("/internal/guilds/:guildId", requireSyncSecret, (req, res) => {
  const guild = client.guilds.cache.get(req.params.guildId);
  if (!guild) return res.status(404).json({ error: "Bot is not in this server." });
  res.json({ id: guild.id, name: guild.name, memberCount: guild.memberCount });
});
app.get("/internal/guilds/:guildId/roles", requireSyncSecret, async (req,res)=>{const guild=client.guilds.cache.get(req.params.guildId);if(!guild)return res.status(404).json({error:"Bot is not in this server."});try{await guild.roles.fetch();res.json({roles:guild.roles.cache.filter(r=>r.id!==guild.id&&!r.managed).sort((a,b)=>b.position-a.position).map(r=>({id:r.id,name:r.name,position:r.position}))});}catch(e){res.status(500).json({error:"Could not load roles."});}});
app.get("/internal/guilds/:guildId/channels", requireSyncSecret, async (req, res) => {
  const guild = client.guilds.cache.get(req.params.guildId);
  if (!guild) return res.status(404).json({ error: "Bot is not in this server." });
  try {
    const channels = await guild.channels.fetch();
    res.json(channels
      .filter(ch => ch && ch.isTextBased() && ch.guild)
      .map(ch => ({ id: ch.id, name: ch.name, type: ch.type }))
      .sort((a, b) => a.name.localeCompare(b.name)));
  } catch (error) {
    console.error("Channel fetch error:", error);
    res.status(500).json({ error: "Could not load channels." });
  }
});
app.post("/internal/guilds/:guildId/test-welcome", requireSyncSecret, async (req, res) => {
  const guild = client.guilds.cache.get(req.params.guildId);
  if (!guild) return res.status(404).json({ error: "Bot is not in this server." });
  try {
    const settings = req.body && req.body.settings || {};
    if (!settings.welcomeChannelId) return res.status(400).json({ error: "Choose a welcome channel first." });
    const channel = await guild.channels.fetch(settings.welcomeChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return res.status(400).json({ error: "Selected channel is unavailable." });
    await sendWelcome(channel, guild, settings, req.body.userId, true);
    res.json({ ok: true });
  } catch (error) {
    console.error("Test welcome error:", error);
    res.status(500).json({ error: "Could not send test message. Check bot channel permissions." });
  }
});

app.listen(port, "0.0.0.0", () => console.log(`Bot API running on port ${port}`));
client.login(token).catch(error => {
  console.error("Bot login failed:", error);
  process.exit(1);
});
