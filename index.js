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

async function applyJoinRoles(member) {
  const settings=getSettings(member.guild.id);
  if(!Array.isArray(settings.joinRoleIds)||!settings.joinRoleIds.length)return;
  if(settings.joinWaitScreening && member.pending)return;
  if(settings.joinDelayEnabled) await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(3600,Number(settings.joinDelaySeconds)||10))*1000));
  const me=member.guild.members.me||await member.guild.members.fetchMe();
  for(const roleId of settings.joinRoleIds){
    const role=member.guild.roles.cache.get(roleId);
    if(role && role.position<me.roles.highest.position && !member.roles.cache.has(roleId)){
      await member.roles.add(role).catch(error=>console.warn("Join role failed:",error.message));
    }
  }
}
client.on("guildMemberAdd", async member => {
  try { await applyJoinRoles(member); } catch(error) { console.error("Join Roles assignment error:",error); }
});
client.on("guildMemberUpdate", async (oldMember,newMember) => {
  if(oldMember.pending && !newMember.pending){
    try { await applyJoinRoles(newMember); } catch(error) { console.error("Join Roles screening assignment error:",error); }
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
  const rules = settings.automodRules || {};
  const member = message.member;
  const now = Date.now();
  const checks = [
    ["spam", () => { const key=message.guild.id+":"+message.author.id+":spam"; const list=(recentMessages.get(key)||[]).filter(x=>now-x<8000);list.push(now);recentMessages.set(key,list);return list.length; }],
    ["channelSpam", () => { const key=message.guild.id+":"+message.author.id+":channels"; const list=(recentMessages.get(key)||[]).filter(x=>now-x.time<10000);list.push({time:now,channel:message.channelId});recentMessages.set(key,list);return new Set(list.map(x=>x.channel)).size; }],
    ["repeated", () => { const key=message.guild.id+":"+message.author.id+":repeat"; const list=(recentMessages.get(key)||[]).filter(x=>now-x.time<15000);list.push({time:now,content:content.toLowerCase()});recentMessages.set(key,list);return list.filter(x=>x.content===content.toLowerCase()).length; }],
    ["characters", () => content.length],
    ["mentions", () => message.mentions.users.size],
    ["attachments", () => message.attachments.size],
    ["emojis", () => (content.match(/<a?:\w+:\d+>|[\u{1F300}-\u{1FAFF}]/gu)||[]).length],
    ["lines", () => content.split(/\r?\n/).length],
    ["caps", () => { const letters=content.replace(/[^A-Za-z]/g,"");return letters.length?content.replace(/[^A-Z]/g,"").length/letters.length*100:0; }],
    ["words", () => content.toLowerCase()]
  ];
  for (const [key, measure] of checks) {
    const rule=rules[key]; if(!rule || !rule.enabled) continue;
    if (Array.isArray(rule.excludedRoleIds) && member && rule.excludedRoleIds.some(id=>member.roles.cache.has(id))) continue;
    const value=measure();
    const conditions=Array.isArray(rule.conditions)?rule.conditions:[];
    for (const condition of conditions) {
      const threshold=Number(condition.threshold)||1;
      const matched=key==="words"
        ? String(value).includes(String(condition.label||"").toLowerCase())
        : Number(value)>=threshold;
      if(matched) return {reason:key,action:condition.action||"delete"};
    }
  }
  return null;
}
client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot || message.webhookId || !message.content) return;
  const settings = getSettings(message.guild.id);
  if (!settings.automodEnabled) return;
  const match = automodReason(message, settings);
  if (!match) return;
  try {
    const me = message.guild.members.me || await message.guild.members.fetchMe();
    if (!me.permissionsIn(message.channel).has("ManageMessages")) {
      console.warn("AutoMod needs Manage Messages permission in #" + message.channel.name);
      return;
    }
    if (match.action === "timeout") {
      if (message.member && me.permissions.has("ModerateMembers")) {
        await message.member.timeout(60_000, "Auto Moderation: " + match.reason);
      }
      await message.delete().catch(()=>{});
    } else if (match.action === "warn") {
      await message.author.send("Your message in " + message.guild.name + " was flagged by Auto Moderation (" + match.reason + ").").catch(()=>{});
    } else {
      await message.delete().catch(()=>{});
    }
    console.log("AutoMod action " + match.action + " for " + match.reason + " in " + message.guild.name);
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
