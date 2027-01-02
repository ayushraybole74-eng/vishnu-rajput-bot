require("dotenv").config();

const express = require("express");
const {
  Client,
  Partials,
  GatewayIntentBits,
  AuditLogEvent,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");
const { createCanvas, loadImage, GlobalFonts } = require("@napi-rs/canvas");
const fs = require("node:fs");
const path = require("node:path");
const { parseGIF, decompressFrames } = require("gifuct-js");
const GIFEncoder = require("gif-encoder-2");
const { AttachmentBuilder } = require("discord.js");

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
app.use(express.json({ limit: "10mb" }));

const client = new Client({
  // Keep Discord REST requests bounded and log response metadata without
  // ever printing authorization headers, request bodies, or token values.
  rest: {
    timeout: 20000,
    makeRequest: async (url, init) => {
      const startedAt = Date.now();
      let route = "unknown";
      try {
        route = new URL(url).pathname;
      } catch {}
      try {
        const response = await fetch(url, init);
        const rateLimitBody = response.status === 429
          ? await response.clone().json().catch(() => ({}))
          : {};
        console.log("Discord REST response:", {
          method: init?.method || "GET",
          route,
          status: response.status,
          durationMs: Date.now() - startedAt,
          retryAfter: response.headers.get("retry-after"),
          resetAfter: response.headers.get("x-ratelimit-reset-after"),
          globalRateLimit: response.headers.get("x-ratelimit-global"),
          rateLimitScope: response.headers.get("x-ratelimit-scope"),
          cfRay: response.headers.get("cf-ray"),
          apiMessage: typeof rateLimitBody.message === "string" ? rateLimitBody.message.slice(0, 160) : null,
          apiRetryAfter: Number.isFinite(Number(rateLimitBody.retry_after)) ? Number(rateLimitBody.retry_after) : null
        });
        return response;
      } catch (error) {
        console.error("Discord REST request failed:", {
          method: init?.method || "GET",
          route,
          durationMs: Date.now() - startedAt,
          name: error?.name || "Error",
          message: String(error?.message || error).slice(0, 180)
        });
        throw error;
      }
    }
  },
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates],
  partials: [Partials.Channel, Partials.Message]
});
let settingsCache = {};
const youtubeLastVideo = new Map();
const kickLastLive = new Map();
const registeredFontFamilies = new Set(["Arial","Georgia","Verdana","Trebuchet MS","Courier New","Impact","sans-serif","serif","monospace","gg sans"]);
function registerLocalFonts(){
  const fontsDir=path.join(__dirname,"fonts");
  try{
    if(!fs.existsSync(fontsDir))fs.mkdirSync(fontsDir,{recursive:true});
    for(const entry of fs.readdirSync(fontsDir,{withFileTypes:true})){
      if(!entry.isFile()||! /\.(ttf|otf)$/i.test(entry.name))continue;
      const file=path.join(fontsDir,entry.name);
      const family=path.basename(entry.name,path.extname(entry.name)).replace(/[_-]+/g," ").replace(/\s+/g," ").trim().slice(0,64);
      try{if(GlobalFonts.registerFromPath(file,family)){registeredFontFamilies.add(family);console.log("Registered welcome font:",family);}}
      catch(error){console.warn("Could not register font",entry.name,error.message);}
    }
  }catch(error){console.warn("Local font directory could not be read:",error.message);}
}

registerLocalFonts();

// The dashboard loads Anton from Google Fonts in the browser preview. The bot
// must register the same font before drawing PNG cards; otherwise Skia may
// silently fall back to a serif system font on the hosting container.
let antonFontLoadPromise = null;
async function ensureDynamicWelcomeFont(requestedFamily) {
  const family = String(requestedFamily || "").trim();
  if (!family) return "Arial";
  if (registeredFontFamilies.has(family) || GlobalFonts.has?.(family)) return family;

  if (family.toLowerCase() === "anton") {
    if (!antonFontLoadPromise) {
      antonFontLoadPromise = (async () => {
        const url = "https://raw.githubusercontent.com/google/fonts/main/ofl/anton/Anton-Regular.ttf";
        const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error("Anton font download returned HTTP " + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > 1024 * 1024) throw new Error("Anton font download size was invalid");
        if (!GlobalFonts.register(bytes, "Anton")) throw new Error("Canvas could not register Anton font");
        registeredFontFamilies.add("Anton");
        console.log("Registered welcome font: Anton");
      })().catch(error => {
        console.warn("Could not load Anton font; using Arial fallback:", error.message);
        return false;
      });
    }
    await antonFontLoadPromise;
    if (registeredFontFamilies.has("Anton") || GlobalFonts.has?.("Anton")) return "Anton";
  }

  // Ask Google Fonts for legacy TrueType sources supported by node-canvas.
  // Inspect every returned face and prefer the latin subset rather than
  // assuming the first CSS URL is a usable TTF.
  try {
    const familyQuery = encodeURIComponent(family).replace(/%20/g, "+");
    const cssResponse = await fetch(
      "https://fonts.googleapis.com/css?family=" + familyQuery + ":400,700,900",
      {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MSIE 8.0; Windows NT 6.1; Trident/4.0)" },
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!cssResponse.ok) throw new Error("Google Fonts CSS returned HTTP " + cssResponse.status);
    const css = await cssResponse.text();
    const fontUrls = [...css.matchAll(/src:\s*url\((https:\/\/[^)]+)\)\s*format\(['"]truetype['"]\)/gi)]
      .map(match => match[1]);
    for (const fontUrl of [...new Set(fontUrls)]) {
      const fontResponse = await fetch(fontUrl, { signal: AbortSignal.timeout(10000) });
      if (!fontResponse.ok) continue;
      const bytes = Buffer.from(await fontResponse.arrayBuffer());
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) continue;
      if (GlobalFonts.register(bytes, family)) {
        registeredFontFamilies.add(family);
        console.log("Registered dynamic image font:", family);
        return family;
      }
    }
    throw new Error("Google Fonts did not provide a usable TrueType font for the latin character set");
  } catch (error) {
    console.warn("Could not load selected font " + family + "; using Arial fallback:", error.message);
  }
  // Arial is a predictable fallback when the selected family is unavailable.
  return "Arial";
}

// Start loading the dashboard default font during service startup so the first
// dynamic-image test does not pay the external font download latency.
void ensureDynamicWelcomeFont("Anton");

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
    autorolesEnabled: true, autoroleIds: []
  };
}
async function checkYouTubeUploads(){
  for(const [guildId,settings] of Object.entries(settingsCache)){
    if(!settings.youtubeEnabled||!settings.youtubeChannelId||!settings.youtubeDestinationId)continue;
    try{
      const feedUrl=`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(settings.youtubeChannelId)}`;
      const response=await fetch(feedUrl,{signal:AbortSignal.timeout(12000),headers:{"User-Agent":"VishnuRajbot/1.0"}});
      if(!response.ok)throw new Error(`YouTube feed returned ${response.status}`);
      const xml=await response.text();
      const entries=[...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match=>{
        const block=match[1];
        const videoId=(block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)||[])[1];
        const title=(block.match(/<title>([\s\S]*?)<\/title>/)||[])[1]||"New YouTube video";
        return videoId?{id:videoId,title:title.replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&lt;/g,"<").replace(/&gt;/g,">"),url:`https://www.youtube.com/watch?v=${videoId}`}:null;
      }).filter(Boolean);
      if(!entries.length)continue;
      const key=guildId+":"+settings.youtubeChannelId;
      const previous=youtubeLastVideo.get(key);
      if(!previous){youtubeLastVideo.set(key,entries[0].id);continue;}
      const fresh=[];
      for(const item of entries){if(item.id===previous)break;fresh.push(item);}
      const channel=client.channels.cache.get(String(settings.youtubeDestinationId))||await client.channels.fetch(settings.youtubeDestinationId).catch(()=>null);
      if(channel&&channel.isTextBased()){
        const feedName=(xml.match(/<author>[\s\S]*?<name>([\s\S]*?)<[/]name>/)||[])[1]||"YouTube";
        const sourceName=feedName.replace(/&amp;/g,"&").replace(/&quot;/g,String.fromCharCode(34)).replace(/&lt;/g,"<").replace(/&gt;/g,">");
        for(const item of fresh.reverse().slice(0,5)){
          const template=String(settings.youtubeMessage||"📢 **{channel}** uploaded a new video!\n**{video.title}**\n{video.url}");
          let content=template.replaceAll("{channel}",sourceName).replaceAll("{video.title}",item.title.slice(0,180)).replaceAll("{video.url}",item.url);
          if(!content.includes(item.url))content+="\n"+item.url;
          // Send a plain YouTube URL (not a custom embed) so Discord can create its native video preview/player.
          await channel.send({content:content.slice(0,1900),allowedMentions:{parse:[]}});
        }
      }
      youtubeLastVideo.set(key,entries[0].id);
    }catch(error){console.warn("YouTube notification check failed for",guildId,error.message);}
  }
}

async function checkKickLive(){
 for(const [guildId,settings] of Object.entries(settingsCache)){
  if(!settings.kickEnabled||!settings.kickChannelUrl||!settings.kickDestinationId)continue;
  try{
   const raw=String(settings.kickChannelUrl).trim().replace(/\/$/,"");
   const slug=raw.split("/").pop().replace(/^@/,"").toLowerCase();
   if(!/^[a-z0-9_]{1,30}$/.test(slug))continue;
   const response=await fetch("https://kick.com/api/v2/channels/"+encodeURIComponent(slug),{headers:{"User-Agent":"Mozilla/5.0 (compatible; VishnuRajbot/1.0)","Accept":"application/json"},signal:AbortSignal.timeout(12000)});
   if(!response.ok)throw new Error("Kick channel returned "+response.status);
   const data=await response.json();
   const stream=data.livestream||data.data?.livestream||null;
   const live=!!stream;
   const key=guildId+":"+slug,previous=kickLastLive.get(key);
   if(live&&previous!==true){
    const channel=client.channels.cache.get(String(settings.kickDestinationId))||await client.channels.fetch(settings.kickDestinationId).catch(()=>null);
    if(channel&&channel.isTextBased()){
     const title=String(stream.session_title||stream.title||"Live on Kick").slice(0,250);
     const link="https://kick.com/"+slug;
     const streamer=String(data.user?.username||data.slug||slug);
     const thumbnail=stream.thumbnail?.url||stream.thumbnail||data.user?.profile_pic||data.profile_pic||"";
     const category=String(stream.categories?.[0]?.name||stream.category?.name||stream.category||"Live");
     const viewers=Number(stream.viewer_count??stream.viewers??0);
     const startedRaw=stream.started_at||stream.start_time||stream.created_at||"";
     const startedAt=startedRaw?new Date(startedRaw).toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short"}):"";
     const variables={channel:String(data.slug||slug),title,url:link,viewers:String(viewers),category,streamer,thumbnail:String(thumbnail||""),startedat:startedAt};
     const template=String(settings.kickMessage||"🔴 **{channel}** is live on Kick!\\n**{title}**\\n{category} · {viewers} viewers\\n{url}");
     const content=template.replace(/\{(channel|title|url|viewers|category|streamer|thumbnail|startedat)\}/g,(match,key)=>variables[key]??match);
     const embed=new EmbedBuilder().setColor(0x53FC18).setTitle(title).setURL(link).setDescription("**"+streamer+"** is now live on Kick.\\n**Category:** "+category+"\\n**Viewers:** "+viewers+(startedAt?"\\n**Started:** "+startedAt:""));
     if(safeImageUrl(thumbnail))embed.setImage(safeImageUrl(thumbnail));
     embed.setTimestamp();
     const watchRow=new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Watch Live").setStyle(ButtonStyle.Link).setURL(link));
     await channel.send({content:content.slice(0,1900),embeds:[embed],components:[watchRow],allowedMentions:{parse:[]}});
    }
   }
   kickLastLive.set(key,live);
  }catch(error){console.warn("Kick notification check failed for",guildId,error.message);}
 }
}
async function syncSettings() {
  try {
    const response = await fetch(dashboardUrl + "/internal/settings", {
      headers: { "x-bot-sync-secret": syncSecret },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`Dashboard settings returned ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Dashboard returned invalid settings data");
    settingsCache = data;
    return true;
  } catch (error) {
    console.error("Settings sync failed:", error.message);
    return false;
  }
}
let settingsSyncPromise=null;
async function refreshSettings(){
 if(settingsSyncPromise)return settingsSyncPromise;
 settingsSyncPromise=syncSettings().finally(()=>{settingsSyncPromise=null;});
 return settingsSyncPromise;
}
function renderMessage(template, guild, userId) {
 return String(template||"").replaceAll("{user}",userId?`<@${userId}>`:"a new member").replaceAll("{server}",guild.name).replaceAll("{count}",String(guild.memberCount));
}
function welcomeVariableValues(guild,member,channel,userId){
 const user=member?.user,createdAt=user?.createdAt||(userId?new Date(Number((BigInt(userId)>>22n)+1420070400000n)):null),joinedAt=member?.joinedAt||new Date();
 return {usermention:userId?`<@${userId}>`:"a new member",userid:userId||"",username:user?.username||"NewMember",userdisplayname:member?.displayName||user?.globalName||user?.username||"New Member",usercreatedat:createdAt?createdAt.toLocaleString("en-US",{dateStyle:"medium",timeStyle:"short"}):"",userjoinedtimestamp:String(Math.floor(joinedAt.getTime()/1000)),userjoinedat:joinedAt.toLocaleString("en-US",{dateStyle:"medium",timeStyle:"short"}),useravatar:user?.displayAvatarURL({extension:"png",size:1024})||"",guildname:guild.name,guildid:guild.id,guildicon:guild.iconURL({extension:"png",size:1024})||"",guildmembercount:String(guild.memberCount||0),guildvanitycode:guild.vanityURLCode||"",guildowner:guild.ownerId||"",guildcreatedat:guild.createdAt?guild.createdAt.toLocaleDateString("en-US",{dateStyle:"medium"}):"",guildboostcount:String(guild.premiumSubscriptionCount||0),guildboostlevel:String(guild.premiumTier||0),channelname:channel?.name||"",channelid:channel?.id||""};
}
function applyWelcomeVariables(template,values){
 const aliases={user:"usermention",server:"guildname",count:"guildmembercount"};
 return String(template||"").replace(/\$\{([a-zA-Z]+)\}|\{([a-zA-Z]+)\}/g,(match,a,b)=>{const key=a||b,resolved=values[key]??values[aliases[key]];return resolved===undefined?match:String(resolved);});
}
function safeImageUrl(value){try{const url=new URL(String(value||""));return ["https:","http:"].includes(url.protocol)?url.toString():null;}catch{return null;}}
async function createDynamicWelcomeImage(member,vars,config){
 const canvas=createCanvas(1920,1080),ctx=canvas.getContext("2d"),d=config.dynamicImageDesign||{};
 const clamp=(v,min,max,def)=>Math.max(min,Math.min(max,Number.isFinite(Number(v))?Number(v):def));
 const px=(v,def)=>clamp(v,0,100,def)*19.2,py=(v,def)=>clamp(v,0,100,def)*10.8;
  if(!config.overlayOnly){
   const baseColor=/^#[0-9a-fA-F]{6}$/.test(d.backgroundColor||"")?d.backgroundColor:"#243c63";
   const bg=safeImageUrl(config.dynamicImageBackground||config.image);
   if(bg){
    try{
     const im=await loadImage(bg),scale=Math.max(1920/im.width,1080/im.height),w=im.width*scale,h=im.height*scale;
     ctx.drawImage(im,(1920-w)/2,(1080-h)/2,w,h);
    }catch(e){console.warn("Dynamic background load failed:",e.message);}
   }else{
    const fallback=ctx.createLinearGradient(0,0,1920,1080);
    fallback.addColorStop(0,baseColor);fallback.addColorStop(.55,"#4267a6");fallback.addColorStop(1,"#17243a");
    ctx.fillStyle=fallback;ctx.fillRect(0,0,1920,1080);
   }
   // Mirror the dashboard preview's top-to-bottom colour overlay, rather than
   // applying one flat tint across the entire background.
   const oc=/^#[0-9a-fA-F]{6}$/.test(d.overlayColor||"")?d.overlayColor:"#080c1c";
   const oa=clamp(d.overlayOpacity,0,100,42)/100;
   const rgba=(alpha)=>"rgba("+parseInt(oc.slice(1,3),16)+","+parseInt(oc.slice(3,5),16)+","+parseInt(oc.slice(5,7),16)+","+alpha+")";
   const overlay=ctx.createLinearGradient(0,0,0,1080);
   overlay.addColorStop(0,rgba(oa));overlay.addColorStop(1,rgba(oa*.38));
   ctx.fillStyle=overlay;ctx.fillRect(0,0,1920,1080);
   const shade=ctx.createLinearGradient(0,0,0,1080);
   shade.addColorStop(0,"rgba(4,8,18,.08)");shade.addColorStop(1,"rgba(4,8,18,.32)");
   ctx.fillStyle=shade;ctx.fillRect(0,0,1920,1080);
  }else ctx.clearRect(0,0,1920,1080);
 const st=d.shapeType||"none",ss=clamp(d.shapeSize,30,500,180)*1.6,sx=px(d.shapeX,15),sy=py(d.shapeY,50);
 if(st!=="none"){ctx.save();ctx.fillStyle=/^#[0-9a-fA-F]{6}$/.test(d.shapeColor||"")?d.shapeColor:"#5865f2";if(st==="circle"){ctx.beginPath();ctx.arc(sx,sy,ss/2,0,Math.PI*2);ctx.fill();}else if(st==="rounded"){ctx.beginPath();ctx.roundRect(sx-ss/2,sy-ss*.325,ss,ss*.65,24);ctx.fill();}else{ctx.fillRect(sx-ss/2,sy-ss*.325,ss,ss*.65);}ctx.restore();}
 const color=/^#[0-9a-fA-F]{6}$/.test(d.textColor||d.fontColor||"")?(d.textColor||d.fontColor):"#ffffff";
 const requestedFont=String(d.fontFamily||"Anton").trim().slice(0,64);
 const safeRequestedFont=/^[a-zA-Z0-9 _-]{1,64}$/.test(requestedFont)?requestedFont:"Arial";
 const actualFont=await ensureDynamicWelcomeFont(safeRequestedFont);
 const font='"'+actualFont+'", Arial, sans-serif';
 const drawText=(text,xp,yp,size,weight="900",textColor=color,spacingEm=0)=>{ctx.save();const fontSize=clamp(size,8,120,28)*1.6,align=xp<36?"left":xp>64?"right":"center",maxWidth=(xp<36||xp>64?806.4:1689.6),centerX=px(xp,50);ctx.textBaseline="middle";ctx.fillStyle=/^#[0-9a-fA-F]{6}$/.test(textColor||"")?textColor:color;ctx.shadowColor="rgba(0,0,0,.65)";ctx.shadowBlur=7;ctx.font=weight+" "+fontSize+"px "+font;ctx.letterSpacing=(fontSize*spacingEm)+"px";const raw=String(text||"").slice(0,100),words=raw.split(/\s+/),lines=[];let line="";for(const word of words){const candidate=line?line+" "+word:word;if(ctx.measureText(candidate).width<=maxWidth){line=candidate;continue;}if(line)lines.push(line);if(ctx.measureText(word).width<=maxWidth){line=word;continue;}let part="";for(const char of word){if(part&&ctx.measureText(part+char).width>maxWidth){lines.push(part);part=char;}else part+=char;}line=part;}if(line)lines.push(line);const naturalWidth=ctx.measureText(raw).width,boxWidth=Math.min(maxWidth,naturalWidth),anchorX=align==="left"?centerX-boxWidth/2:align==="right"?centerX+boxWidth/2:centerX;ctx.textAlign=align;const lineHeight=fontSize,startY=py(yp,50)-((lines.length-1)*lineHeight)/2;lines.forEach((value,index)=>ctx.fillText(value,anchorX,startY+index*lineHeight,boxWidth||maxWidth));ctx.restore();};
 const drawAvatar=async(url,xp,yp,size,shape="circle",border=true)=>{if(!url)return;try{const im=await loadImage(url),cx=px(xp,50),cy=py(yp,50),w=clamp(size,8,480,80),left=cx-w/2,top=cy-w/2,ring=border?w*.045:0,content=Math.max(1,w-ring*2),radius=shape==="rounded"?w*.2:0;ctx.save();ctx.shadowColor=border?"rgba(0,0,0,.45)":"transparent";ctx.shadowBlur=border?18:0;ctx.shadowOffsetY=border?4:0;ctx.beginPath();if(shape==="circle")ctx.arc(cx,cy,w/2,0,Math.PI*2);else if(shape==="rounded")ctx.roundRect(left,top,w,w,radius);else ctx.rect(left,top,w,w);ctx.clip();const scale=Math.max(content/im.width,content/im.height),sw=im.width*scale,sh=im.height*scale;ctx.drawImage(im,left+ring+(content-sw)/2,top+ring+(content-sh)/2,sw,sh);ctx.restore();if(border){const inset=ring/2;ctx.save();ctx.beginPath();if(shape==="circle")ctx.arc(cx,cy,w/2-inset,0,Math.PI*2);else if(shape==="rounded")ctx.roundRect(left+inset,top+inset,w-ring,w-ring,Math.max(0,radius-inset));else ctx.rect(left+inset,top+inset,w-ring,w-ring);ctx.lineWidth=ring;ctx.strokeStyle=/^#[0-9a-fA-F]{6}$/.test(d.avatarRingColor||"")?d.avatarRingColor:"#fff";ctx.stroke();ctx.restore();}}catch(e){console.warn("Dynamic image layer failed:",e.message);}};
 const layout=d.layout||"classic";
 // Keep the generated PNG positions identical to renderKoyaStyleImagePreview()
 // in the dashboard. The browser preview intentionally treats Left/Right/Classic
 // as layout presets, so saved per-element alignment values must not override them.
 const preset=layout==="left"
  ?{ax:23,ay:50,nx:62,ny:43,wx:62,wy:53,cx:62,cy:63}
  :layout==="right"
   ?{ax:77,ay:50,nx:38,ny:43,wx:38,wy:53,cx:38,cy:63}
   :{ax:50,ay:34,nx:50,ny:81,wx:50,wy:69,cx:50,cy:91};
 const avatarOn=d.showAvatar!==false,usernameOn=d.showUsername!==false,welcomeTextOn=d.showWelcomeText!==false,serverOn=!!d.showServerName,serverIconOn=!!d.showServerIcon,countOn=d.showMemberCount!==false;
 if(avatarOn)await drawAvatar(vars.useravatar,preset.ax,preset.ay,clamp(d.avatarSize,60,220,200)*1.92,d.avatarShape||"circle");
 if(serverIconOn)await drawAvatar(vars.guildicon,d.serverIconX??12,d.serverIconY??12,(d.serverIconSize??72)*1.6,"circle",false);
 
 const fontScale=clamp(d.fontSize,18,90,48)/48;
 if(usernameOn)drawText(String(vars.username||"NewMember").toUpperCase(),preset.nx,preset.ny,clamp(d.usernameSize,12,72,50.4)*fontScale,"900",d.usernameColor||color,.015);
 if(welcomeTextOn)drawText(String(config.headingText||d.headingText||"WELCOME TO THE SERVER").toUpperCase(),preset.wx,preset.wy,clamp(d.welcomeSize,12,64,64.8)*fontScale,"900",d.titleColor||d.messageColor||color,.005);
 if(serverOn)drawText(vars.guildname,d.serverNameX??50,d.serverNameY??12,(d.serverNameSize??30)*fontScale);
 if(countOn)drawText("MEMBER #"+vars.guildmembercount,preset.cx,preset.cy,clamp(d.memberCountSize,10,48,33.6)*fontScale,"800",d.messageColor||color,.04);
 // User-created layers are drawn after the preset layers.
 for(const layer of (Array.isArray(d.customLayers)?d.customLayers.slice(0,30):[])){
  if(!layer||layer.visible===false)continue;
  const x=px(layer.x,50),y=py(layer.y,50),size=clamp(layer.size,8,500,42)*1.6,type=layer.type;
  if(type==="text"){ctx.save();ctx.fillStyle=/^#[0-9a-fA-F]{6}$/.test(layer.color||"")?layer.color:"#ffffff";ctx.textAlign="center";ctx.textBaseline="middle";ctx.shadowColor="rgba(0,0,0,.65)";ctx.shadowBlur=7;ctx.font="bold "+clamp(size,8,160,42)*1.6+"px "+font;ctx.fillText(applyWelcomeVariables(String(layer.content||"").slice(0,200),vars),x,y,1760);ctx.restore();}
  else if(type==="shape"){const shape=["circle","rect","rounded"].includes(layer.shape)?layer.shape:"rounded";ctx.save();ctx.fillStyle=/^#[0-9a-fA-F]{6}$/.test(layer.color||"")?layer.color:"#5865f2";if(shape==="circle"){ctx.beginPath();ctx.arc(x,y,size/2,0,Math.PI*2);ctx.fill();}else if(shape==="rounded"){ctx.beginPath();ctx.roundRect(x-size/2,y-size*.325,size,size*.65,Math.min(28,size*.12));ctx.fill();}else ctx.fillRect(x-size/2,y-size*.325,size,size*.65);ctx.restore();}
  else if(type==="image"){const url=safeImageUrl(applyWelcomeVariables(layer.content||"",vars));if(url){try{const image=await loadImage(url),w=size,h=w*(image.height/image.width);ctx.drawImage(image,x-w/2,y-h/2,w,h);}catch(error){console.warn("Custom dynamic image layer failed:",error.message);}}}
 }
 const png=await canvas.encode("png");return config.returnBuffer?png:new AttachmentBuilder(png,{name:"welcome-card.png"});
}
async function renderGifWithOverlay(url,member,vars,config){
 const response=await fetch(url,{signal:AbortSignal.timeout(15000),headers:{"User-Agent":"Mozilla/5.0"}});
 if(!response.ok)throw new Error("GIF download returned "+response.status);
 const source=new Uint8Array(await response.arrayBuffer());
 const parsed=parseGIF(source),frames=decompressFrames(parsed,true);
 if(!frames.length)throw new Error("GIF contains no frames");
 const width=Number(parsed.lsd?.width)||frames[0].dims.width,height=Number(parsed.lsd?.height)||frames[0].dims.height;
 if(width>1800||height>1200||frames.length>80)throw new Error("GIF is too large to safely process");
 const overlayBuffer=await createDynamicWelcomeImage(member,vars,{...config,overlayOnly:true,returnBuffer:true});
 const overlay=await loadImage(overlayBuffer);
 const base=createCanvas(width,height),baseCtx=base.getContext("2d");
 baseCtx.fillStyle="#101827";baseCtx.fillRect(0,0,width,height);
 const output=createCanvas(1200,420),outCtx=output.getContext("2d");
 const encoder=new GIFEncoder(1200,420);encoder.setRepeat(0);encoder.setQuality(12);encoder.start();
 let previous=null,restoreCanvas=null;
 for(const frame of frames){
  if(previous){
   if(previous.disposalType===2)baseCtx.clearRect(previous.dims.left,previous.dims.top,previous.dims.width,previous.dims.height);
   else if(previous.disposalType===3&&restoreCanvas){baseCtx.clearRect(0,0,width,height);baseCtx.drawImage(restoreCanvas,0,0);}
  }
  let restore=null;
  if(frame.disposalType===3){restore=createCanvas(width,height);restore.getContext("2d").drawImage(base,0,0);}
  const patch=baseCtx.createImageData(frame.dims.width,frame.dims.height);patch.data.set(frame.patch);
  baseCtx.putImageData(patch,frame.dims.left,frame.dims.top);
  outCtx.clearRect(0,0,1200,420);
  const scale=Math.max(1200/width,420/height),w=width*scale,h=height*scale;
  outCtx.drawImage(base,(1200-w)/2,(420-h)/2,w,h);
  outCtx.drawImage(overlay,0,0,1200,420);
  encoder.setDelay(Math.max(40,Math.min(1000,Number(frame.delay)||100)));encoder.addFrame(outCtx);
  previous=frame;restoreCanvas=restore;
 }
 encoder.finish();return Buffer.from(encoder.out.getData());
}
async function sendWelcome(channel,guild,settings,userId,isTest=false,providedMember=null){
 const config=settings.welcomeEmbedConfig||{},files=[],dynamicEnabled=!!config.dynamicImageEnabled;
 // Prefer Gateway/member cache. A REST member lookup is only needed when a dynamic image needs profile data.
 const member=userId?(providedMember||guild.members.cache.get(String(userId))||(dynamicEnabled?await guild.members.fetch(String(userId)).catch(()=>null):null)):null;
 const vars=welcomeVariableValues(guild,member,channel,userId),message=applyWelcomeVariables(settings.welcomeMessage,vars);
 if(dynamicEnabled){
  if(!member)throw new Error("Could not load a sample member for the Dynamic Image. Please retry the test.");
  files.push(await createDynamicWelcomeImage(member,vars,config));
 }
 const outputMode=config.outputMode||config.dynamicImageDesign?.outputMode||"automatic",sendAsEmbed=outputMode==="embed"?true:outputMode==="attachment"?false:settings.welcomeEmbed;if(sendAsEmbed){
  const color=/^#[0-9a-fA-F]{6}$/.test(config.color||"")?parseInt(config.color.slice(1),16):0x5865F2,embed=new EmbedBuilder().setColor(color).setDescription(message.slice(0,4096));
  const author=config.author?applyWelcomeVariables(config.author,vars):"",authorIcon=safeImageUrl(applyWelcomeVariables(config.authorIcon,vars)),title=config.title?applyWelcomeVariables(config.title,vars):"",thumbnail=safeImageUrl(applyWelcomeVariables(config.thumbnail,vars)),image=safeImageUrl(applyWelcomeVariables(config.image,vars)),footer=config.footer?applyWelcomeVariables(config.footer,vars):guild.name,footerIcon=safeImageUrl(applyWelcomeVariables(config.footerIcon,vars));
  if(author)embed.setAuthor({name:author.slice(0,256),...(authorIcon?{iconURL:authorIcon}:{})});if(title)embed.setTitle(title.slice(0,256));if(thumbnail)embed.setThumbnail(thumbnail);
  if(dynamicEnabled)embed.setImage("attachment://welcome-card.png");else if(image)embed.setImage(image);
  if(footer)embed.setFooter({text:footer.slice(0,2048),...(footerIcon?{iconURL:footerIcon}:{})});if(config.timestamp!==false)embed.setTimestamp();
  await channel.send({embeds:[embed],files,allowedMentions:{users:userId?[userId]:[]}});
 }else{
  await channel.send({content:message.slice(0,2000),files,allowedMentions:{users:userId?[userId]:[]}});
 }
}


function leaderboardIntervalMs(cfg={}){
 const type=String(cfg.interval||"weekly");
 if(type==="monthly")return 30*86400000;
 if(type==="yearly")return 365*86400000;
 if(type==="custom")return Math.max(1,Math.min(365,Number(cfg.customDays)||7))*86400000;
 return 7*86400000;
}
function leaderboardTotalXp(data={}){
 const level=Math.max(0,Number(data.level)||0),xp=Math.max(0,Number(data.xp)||0);
 const legacyTotal=Array.from({length:Math.min(level,10000)},(_,i)=>100+i*i*50).reduce((a,b)=>a+b,0)+xp;
 return Math.max(0,Number(data.totalXp)||legacyTotal);
}
async function makeLeaderboardImage(guild,settings){
 const W=1600,H=1420,canvas=createCanvas(W,H),ctx=canvas.getContext("2d"),cfg=settings.leaderboard||{};
 let drawn=false;
 if(cfg.backgroundEnabled!==false&&typeof cfg.backgroundImage==="string"&&/^https:\/\//i.test(cfg.backgroundImage)){
  try{const u=new URL(cfg.backgroundImage);if(!["localhost","127.0.0.1","0.0.0.0"].includes(u.hostname)){const response=await fetch(u.href,{signal:AbortSignal.timeout(10000)});const type=String(response.headers.get("content-type")||"").toLowerCase();if(response.ok&&type.startsWith("image/")){const bytes=Buffer.from(await response.arrayBuffer());if(bytes.length<=8*1024*1024){const bg=await loadImage(bytes);const scale=Math.max(W/bg.width,H/bg.height);ctx.drawImage(bg,(W-bg.width*scale)/2,(H-bg.height*scale)/2,bg.width*scale,bg.height*scale);drawn=true;}}}}catch(e){console.warn("Leaderboard background unavailable:",e.message);}
 }
 if(!drawn){const palettes={aurora:["#172b55","#7153a6"],midnight:["#101827","#34445d"],violet:["#30165d","#8b4fa8"],ocean:["#063b55","#277d91"]},colors=palettes[cfg.backgroundPreset]||palettes.aurora;const g=ctx.createLinearGradient(0,0,W,H);g.addColorStop(0,colors[0]);g.addColorStop(1,colors[1]);ctx.fillStyle=g;ctx.fillRect(0,0,W,H);}
 const opacity=Math.max(0,Math.min(90,Number(cfg.overlayOpacity??48)))/100;
 ctx.fillStyle="rgba(5,10,25,"+opacity+")";ctx.fillRect(0,0,W,H);
 const title=String(cfg.title||"SERVER LEADERBOARD").slice(0,60);
 ctx.fillStyle="#fff";ctx.textAlign="center";ctx.font="900 58px Arial";ctx.fillText(title,W/2,82);
 ctx.font="24px Arial";ctx.fillStyle="#cbd5ff";ctx.fillText(String(guild.name).slice(0,70),W/2,120);
 const entries=Object.entries(settings.levelingMembers||{}).map(([id,v])=>({id,level:Math.max(0,Number(v.level)||0),xp:Math.max(0,Number(v.xp)||0),totalXp:leaderboardTotalXp(v)})).sort((a,b)=>b.totalXp-a.totalXp||b.level-a.level||b.xp-a.xp);
 const top=[];
 for(const e of entries){const member=guild.members.cache.get(e.id)||await guild.members.fetch(e.id).catch(()=>null);if(member&&!member.user.bot)top.push({...e,member});if(top.length===10)break;}
 if(!top.length){ctx.font="32px Arial";ctx.fillStyle="#fff";ctx.fillText("No XP members yet",W/2,600);}
 const podium=[top[1],top[0],top[2]],podiumX=[390,800,1210],podiumY=[270,220,270],podiumH=[330,380,330],podiumColors=["#9aa8c7","#ffd166","#cd8b63"];
 for(let i=0;i<podium.length;i++){
  const e=podium[i];if(!e)continue;const x=podiumX[i],y=podiumY[i],h=podiumH[i],rank=i===0?2:i===1?1:3;
  ctx.fillStyle="rgba(16,25,50,.9)";ctx.beginPath();ctx.roundRect(x-165,y,330,h,24);ctx.fill();ctx.strokeStyle=podiumColors[i];ctx.lineWidth=5;ctx.stroke();
  ctx.fillStyle=podiumColors[i];ctx.font="900 34px Arial";ctx.textAlign="center";ctx.fillText("#"+rank,x,y+48);
  try{const avatarUrl=e.member.displayAvatarURL({extension:"png",size:256})||e.member.user.displayAvatarURL({extension:"png",size:256});const av=await loadImage(avatarUrl);ctx.save();ctx.beginPath();ctx.arc(x,y+125,66,0,Math.PI*2);ctx.clip();ctx.drawImage(av,x-66,y+59,132,132);ctx.restore();}catch{ctx.save();ctx.fillStyle="#33456f";ctx.beginPath();ctx.arc(x,y+125,66,0,Math.PI*2);ctx.fill();ctx.fillStyle="#fff";ctx.font="bold 42px Arial";ctx.textAlign="center";ctx.fillText(String(e.member.displayName||e.member.user.username).slice(0,1).toUpperCase(),x,y+140);ctx.restore();}
  ctx.fillStyle="#fff";ctx.font="bold 26px Arial";ctx.fillText(String(e.member.displayName||e.member.user.username).slice(0,18),x,y+225);
  ctx.font="bold 22px Arial";ctx.fillStyle="#cbd5ff";ctx.fillText("LEVEL "+e.level,x,y+263);
  ctx.fillStyle="#fff";ctx.fillText(e.totalXp.toLocaleString()+" TOTAL EXP",x,y+300);
  const next=xpNext(e.level),progress=Math.max(0,Math.min(1,e.xp/next));
  ctx.fillStyle="rgba(255,255,255,.18)";ctx.beginPath();ctx.roundRect(x-115,y+315,230,12,6);ctx.fill();
  ctx.fillStyle=podiumColors[i];ctx.beginPath();ctx.roundRect(x-115,y+315,230*progress,12,6);ctx.fill();
 }
 ctx.textAlign="left";
 for(let i=3;i<top.length;i++){
  const e=top[i],y=700+(i-3)*92;
  ctx.fillStyle="rgba(12,20,42,.9)";ctx.beginPath();ctx.roundRect(150,y,1300,76,16);ctx.fill();
  ctx.fillStyle="#9fb2ff";ctx.font="bold 30px Arial";ctx.fillText("#"+(i+1),180,y+48);
  try{const avatarUrl=e.member.displayAvatarURL({extension:"png",size:128})||e.member.user.displayAvatarURL({extension:"png",size:128});const av=await loadImage(avatarUrl);ctx.save();ctx.beginPath();ctx.arc(270,y+38,27,0,Math.PI*2);ctx.clip();ctx.drawImage(av,243,y+11,54,54);ctx.restore();}catch{ctx.save();ctx.fillStyle="#33456f";ctx.beginPath();ctx.arc(270,y+38,27,0,Math.PI*2);ctx.fill();ctx.fillStyle="#fff";ctx.font="bold 18px Arial";ctx.textAlign="center";ctx.fillText(String(e.member.displayName||e.member.user.username).slice(0,1).toUpperCase(),270,y+44);ctx.restore();}
  ctx.fillStyle="#fff";ctx.font="bold 25px Arial";ctx.fillText(String(e.member.displayName||e.member.user.username).slice(0,28),320,y+34);
  ctx.font="20px Arial";ctx.fillStyle="#aebbe0";ctx.fillText("LEVEL "+e.level,320,y+60);
  ctx.textAlign="right";ctx.fillStyle="#fff";ctx.font="bold 24px Arial";ctx.fillText(e.totalXp.toLocaleString()+" TOTAL EXP",1405,y+45);ctx.textAlign="left";
 }
 return new AttachmentBuilder(canvas.toBuffer("image/png"),{name:"server-leaderboard.png"});
}async function sendServerLeaderboard(guild,settings,channelId){
 const channel=guild.channels.cache.get(String(channelId))||await guild.channels.fetch(String(channelId)).catch(()=>null);
 if(!channel||!channel.isTextBased())throw new Error("Selected leaderboard channel is unavailable.");
 const me=guild.members.me||await guild.members.fetchMe(),perms=channel.permissionsFor(me);
 if(!perms?.has(["ViewChannel","SendMessages","AttachFiles"]))throw new Error("Bot needs View Channel, Send Messages and Attach Files permissions in the leaderboard channel.");
 const image=await makeLeaderboardImage(guild,settings);
 await channel.send({content:"🏆 **"+String(settings.leaderboard?.title||"Server Leaderboard").slice(0,100)+"**",files:[image],allowedMentions:{parse:[]}});
}
async function checkLeaderboardSchedules(){
 const now=Date.now();
 for(const guild of client.guilds.cache.values()){
  const settings=settingsCache[guild.id],cfg=settings?.leaderboard;
  if(!cfg?.enabled||!cfg.channelId||!Number(cfg.nextRunAt)||now<Number(cfg.nextRunAt))continue;
  try{
   await sendServerLeaderboard(guild,settings,cfg.channelId);
   const nextRunAt=now+leaderboardIntervalMs(cfg);
   cfg.nextRunAt=nextRunAt;cfg.lastSentAt=now;
   await fetch(dashboardUrl+"/internal/leaderboard/sent",{method:"POST",headers:{"Content-Type":"application/json","x-bot-sync-secret":syncSecret},body:JSON.stringify({guildId:guild.id,lastSentAt:now,nextRunAt}),signal:AbortSignal.timeout(10000)}).then(r=>{if(!r.ok)throw new Error("Dashboard schedule state returned "+r.status);});
  }catch(error){console.warn("Scheduled leaderboard failed for "+guild.name+":",error.message);}
 }
}

client.once("ready", () => {
  console.log(`Vishnu Rajput Bot online: ${client.user.tag}`);
  syncSettings();
  let settingsSyncRunning = false;
  setInterval(async () => {
    if (settingsSyncRunning) return;
    settingsSyncRunning = true;
    try { await syncSettings(); } catch (error) { console.warn("Settings sync failed:", error.message); }
    finally { settingsSyncRunning = false; }
  }, 15000);
  // Voice XP scheduler: award once per active voice member each minute.
  setInterval(async()=>{for(const guild of client.guilds.cache.values()){const settings=getSettings(guild.id);if(!settings.leveling?.enabled||!settings.leveling?.voiceXp)continue;for(const state of guild.voiceStates.cache.values()){if(state.channelId&&state.member)try{await awardVoiceXp(guild,state.member,settings);}catch(error){console.warn("Voice XP tick failed:",error.message);}}}},60000);
  let leaderboardCheckRunning=false;
  setInterval(async()=>{if(leaderboardCheckRunning)return;leaderboardCheckRunning=true;try{await checkLeaderboardSchedules();}catch(e){console.warn("Leaderboard scheduler error:",e.message);}finally{leaderboardCheckRunning=false;}},60000);
  setInterval(()=>{void refreshSettings();},30000);
  let youtubeCheckRunning = false;
  let kickCheckRunning = false;
  setInterval(async () => {
    if (youtubeCheckRunning) return;
    youtubeCheckRunning = true;
    try { await checkYouTubeUploads(); } catch (error) { console.warn("YouTube poll failed:", error.message); }
    finally { youtubeCheckRunning = false; }
  }, 5 * 60 * 1000);
  setInterval(async () => {
    if (kickCheckRunning) return;
    kickCheckRunning = true;
    try { await checkKickLive(); } catch (error) { console.warn("Kick poll failed:", error.message); }
    finally { kickCheckRunning = false; }
  }, 5 * 60 * 1000);
  setInterval(() => {
    const now = Date.now();
    pruneRecentMessages(now);
    pruneTimedMap(levelCooldowns, now);
    pruneTimedMap(voiceXpAwardedAt, now);
  }, 5 * 60 * 1000);
  setTimeout(checkYouTubeUploads, 12000);
  setTimeout(checkKickLive, 18000);
});
const welcomeSentMembers = new Map();
async function sendConfiguredWelcome(member, source) {
  const key=member.guild.id+":"+member.id,now=Date.now(),last=welcomeSentMembers.get(key);
  if(last&&now-last<10*60*1000)return;
  const refreshed=await refreshSettings();
  if(!refreshed){
    await new Promise(resolve=>setTimeout(resolve,2000));
    await refreshSettings();
  }
  const settings=getSettings(member.guild.id);
  if(!settings.welcomeEnabled||!settings.welcomeChannelId){
    console.warn("Welcome skipped:",{guildId:member.guild.id,userId:member.id,source,settingsSynced:refreshed,welcomeEnabled:!!settings.welcomeEnabled,channelConfigured:!!settings.welcomeChannelId});
    return;
  }
  const channel=member.guild.channels.cache.get(String(settings.welcomeChannelId))||await member.guild.channels.fetch(String(settings.welcomeChannelId)).catch(()=>null);
  if(!channel||!channel.isTextBased()){
    console.warn("Welcome channel unavailable:",{guildId:member.guild.id,channelId:settings.welcomeChannelId,source});
    return;
  }
  const me=member.guild.members.me||await member.guild.members.fetchMe();
  const perms=channel.permissionsFor(me);
  const required=["ViewChannel","SendMessages"];
  const mode=settings.welcomeEmbedConfig?.outputMode||settings.welcomeEmbedConfig?.dynamicImageDesign?.outputMode||"automatic";
  const embed=mode==="embed"||(mode!=="attachment"&&settings.welcomeEmbed!==false);
  if(embed)required.push("EmbedLinks");
  if(settings.welcomeEmbedConfig?.dynamicImageEnabled)required.push("AttachFiles");
  const missing=required.filter(permission=>!perms?.has(permission));
  if(missing.length){
    console.error("Welcome cannot send; missing channel permissions:",{guildId:member.guild.id,channelId:channel.id,missing});
    return;
  }
  try{
    await sendWelcome(channel,member.guild,settings,member.id,false,member);
    welcomeSentMembers.set(key,Date.now());
    console.log("Welcome sent:",{guildId:member.guild.id,userId:member.id,channelId:channel.id,source});
  }catch(error){console.error("Welcome send failed:",{guildId:member.guild.id,userId:member.id,channelId:channel.id,source,error:error.message});}
}
client.on("guildMemberAdd", async member => {
  try { await refreshSettings(); } catch(error) { console.error("Welcome settings refresh failed:",error.message); }
  try { const s=getSettings(member.guild.id); const me=member.guild.members.me || await member.guild.members.fetchMe(); if(s.autorolesEnabled && Array.isArray(s.autoroleIds)) { for(const roleId of s.autoroleIds) { const role=member.guild.roles.cache.get(roleId); if(role && role.position < me.roles.highest.position) await member.roles.add(role).catch(e=>console.warn("Auto role failed:",e.message)); } } } catch(e) { console.error("Auto Roles error:",e.message); }
  await sendConfiguredWelcome(member,"guildMemberAdd");
  try {
    const settings=getSettings(member.guild.id);
    if(settings.dmWelcomeEnabled){
      const vars=welcomeVariableValues(member.guild,member,null,member.id);
      const cfg=settings.dmWelcomeEmbedConfig||{},files=[];if(cfg.dynamicImageEnabled)files.push(await createDynamicWelcomeImage(member,vars,{dynamicImageBackground:cfg.dynamicImageBackground,dynamicImageDesign:cfg.dynamicImageDesign||{},headingText:cfg.dynamicImageDesign?.headingText||"WELCOME TO THE SERVER"}));
      const content=applyWelcomeVariables(settings.dmWelcomeMessage||"Welcome to ${guildname}, ${username}!",vars);
      if(settings.dmWelcomeEmbed!==false){
        const dmCfg=settings.dmWelcomeEmbedConfig||{};
        const color=/^#[0-9a-fA-F]{6}$/.test(dmCfg.color||"")?parseInt(dmCfg.color.slice(1),16):0x5865F2;
        const embed=new EmbedBuilder().setColor(color).setDescription(content.slice(0,4096));
        const title=applyWelcomeVariables(dmCfg.title||"",vars),image=safeImageUrl(applyWelcomeVariables(dmCfg.image||"",vars)),thumb=safeImageUrl(applyWelcomeVariables(dmCfg.thumbnail||"",vars)),footer=applyWelcomeVariables(dmCfg.footer||"",vars);
        if(title)embed.setTitle(title.slice(0,256));if(dmCfg.dynamicImageEnabled)embed.setImage("attachment://welcome-card.png");else if(image)embed.setImage(image);if(thumb)embed.setThumbnail(thumb);if(footer)embed.setFooter({text:footer.slice(0,2048)});if(dmCfg.timestamp!==false)embed.setTimestamp();
        await member.send({embeds:[embed],files,allowedMentions:{parse:[]}});
      }else await member.send({content:content.slice(0,2000),files,allowedMentions:{parse:[]}});
    }
  } catch(error) { console.warn("DM Welcome could not be sent:",error.message); }
});
client.on("guildMemberUpdate",async(oldMember,newMember)=>{
  const nicknameChanged=oldMember.nickname!==newMember.nickname;
  const avatarChanged=oldMember.avatar!==newMember.avatar;
  const screeningChanged=oldMember.pending!==newMember.pending;
  const added=newMember.roles.cache.filter(role=>!oldMember.roles.cache.has(role.id));
  const removed=oldMember.roles.cache.filter(role=>!newMember.roles.cache.has(role.id));
  const rolesChanged=added.size||removed.size;
  const nicknameActor=nicknameChanged?await findAuditActor(newMember.guild,AuditLogEvent.MemberUpdate,newMember.id,["nick"]):null;
  const roleActor=rolesChanged?await findAuditActor(newMember.guild,AuditLogEvent.MemberUpdate,newMember.id,["$add","$remove","roles"]):null;
  if(nicknameChanged)sendAuditLog(newMember.guild,"memberNickname","Nickname changed","Member: "+auditMention(newMember.user)+"\nBefore: "+(oldMember.nickname||"None")+"\nAfter: "+(newMember.nickname||"None")+"\nChanged by: "+auditMention(nicknameActor),0x5865F2,nicknameActor,auditAvatar(newMember.user),[nicknameActor,newMember.user]);
  if(avatarChanged)sendAuditLog(newMember.guild,"memberAvatar","Member avatar updated","Member: "+auditMention(newMember.user)+" updated their server avatar.\nChanged by: "+auditMention(newMember.user),0x5865F2,newMember.user,auditAvatar(newMember.user),[newMember.user]);
  if(screeningChanged)sendAuditLog(newMember.guild,"memberUpdate","Member screening updated","Member: "+auditMention(newMember.user)+" "+(newMember.pending?"entered":"completed")+" membership screening.",0x5865F2,newMember.user,auditAvatar(newMember.user),[newMember.user]);
  if(rolesChanged)sendAuditLog(newMember.guild,"memberRoleUpdate","Member roles updated","Member: "+auditMention(newMember.user)+"\nAdded: "+(added.map(role=>role.name).join(", ")||"None")+"\nRemoved: "+(removed.map(role=>role.name).join(", ")||"None")+"\nChanged by: "+auditMention(roleActor),0x5865F2,roleActor,auditAvatar(newMember.user),[roleActor,newMember.user]);
  if(!oldMember.premiumSince&&newMember.premiumSince)sendAuditLog(newMember.guild,"memberBoost","Server boosted","Member: "+auditMention(newMember.user)+" started boosting the server.",0xF47FFF,newMember.user,auditAvatar(newMember.user),[newMember.user]);
  if(oldMember.premiumSince&&!newMember.premiumSince)sendAuditLog(newMember.guild,"memberUnboost","Boost ended","Member: "+auditMention(newMember.user)+" stopped boosting the server.",0xF17B86,newMember.user,auditAvatar(newMember.user),[newMember.user]);
});
  if(oldMember.pending&&!newMember.pending){
    await sendConfiguredWelcome(newMember,"screeningCompleted");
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
    const channel = member.guild.channels.cache.get(String(settings.goodbyeChannelId)) || await member.guild.channels.fetch(settings.goodbyeChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    const vars=welcomeVariableValues(member.guild,member,channel,member.id);
    const content=applyWelcomeVariables(settings.goodbyeMessage||"Goodbye ${username}.",vars);
    const cfg=settings.goodbyeImageConfig||{},welcomeCfg=settings.welcomeEmbedConfig||{},files=[],dynamicEnabled=!!cfg.dynamicImageEnabled;
    const outputMode=cfg.outputMode||cfg.dynamicImageDesign?.outputMode||"automatic",useEmbed=outputMode==="embed"||(outputMode!=="attachment"&&settings.goodbyeEmbed!==false);
    const image=safeImageUrl(applyWelcomeVariables(cfg.image||"",vars)),thumbnail=safeImageUrl(applyWelcomeVariables(cfg.thumbnail||"",vars)),footer=applyWelcomeVariables(cfg.footer||member.guild.name,vars),footerIcon=safeImageUrl(applyWelcomeVariables(cfg.footerIcon||"",vars));
    if(dynamicEnabled){
      const dynamicConfig={...welcomeCfg,...cfg,dynamicImageDesign:cfg.dynamicImageDesign||welcomeCfg.dynamicImageDesign||{},dynamicImageBackground:image||cfg.dynamicImageBackground||cfg.image||"",headingText:cfg.dynamicImageDesign?.headingText||"GOODBYE FROM THE SERVER"};
      files.push(await createDynamicWelcomeImage(member,vars,dynamicConfig));
    }
    if(useEmbed){
      const color=/^#[0-9a-fA-F]{6}$/.test(cfg.color||"")?parseInt(cfg.color.slice(1),16):0x5865F2;
      const embed=new EmbedBuilder().setColor(color).setTitle("Goodbye!").setDescription(content.slice(0,4096));
      if(dynamicEnabled)embed.setImage("attachment://welcome-card.png");else if(image)embed.setImage(image);
      if(thumbnail)embed.setThumbnail(thumbnail);if(footer)embed.setFooter({text:footer.slice(0,2048),...(footerIcon?{iconURL:footerIcon}:{})});if(cfg.timestamp!==false)embed.setTimestamp();
      await channel.send({embeds:[embed],files,allowedMentions:{users:[member.id]}});
    }else await channel.send({content:content.slice(0,2000),files,allowedMentions:{users:[member.id]}});

  } catch (error) {
    console.error("Goodbye event error:", error);
  }
});

function auditName(user){return user?.displayName||user?.globalName||user?.username||user?.tag||"Unknown";}
function auditMention(user){return user?.id?"<@"+user.id+">":"Unknown";}
function auditAvatar(user){try{return user?.displayAvatarURL?.({extension:"png",size:128})||null;}catch{return null;}}
async function sendAuditLog(guild,eventKey,title,description,color=0x5865F2,actor=null,thumbnailUrl=null,targets=[]){
  try{let settings=getSettings(guild.id),destinationId=settings.logsEventChannels?.[eventKey]||settings.logsChannelId;if(!settings.logsEnabled||!destinationId||settings.logsEvents?.[eventKey]===false){await refreshSettings();settings=getSettings(guild.id);destinationId=settings.logsEventChannels?.[eventKey]||settings.logsChannelId;}if(!settings.logsEnabled||!destinationId||settings.logsEvents?.[eventKey]===false){console.warn("Audit log skipped: logging disabled, event disabled, or channel missing.",{guildId:guild.id,eventKey,logsEnabled:!!settings.logsEnabled,channelConfigured:!!destinationId,eventEnabled:settings.logsEvents?.[eventKey]!==false});return;}const channel=await guild.channels.fetch(destinationId).catch(error=>{console.warn("Audit log channel fetch failed:",{guildId:guild.id,eventKey,channelId:destinationId,message:error.message});return null;});if(!channel||!channel.isTextBased()){console.warn("Audit log destination is not a text channel:",{guildId:guild.id,eventKey,channelId:destinationId});return;}const actorName=auditName(actor);const baseDescription=String(description||"");const customTemplate=String(settings.logsEventMessages?.[eventKey]||"").trim();const renderedDescription=customTemplate?customTemplate.replace(/\{(title|description|server|actor)\}/gi,(_,key)=>({title,description:baseDescription,server:guild.name,actor:actorName}[key.toLowerCase()]??"")):baseDescription;const embed=new EmbedBuilder().setColor(/^#[0-9a-f]{6}$/i.test(settings.logsEmbedColor||"")?settings.logsEmbedColor:color).setTitle(title).setDescription(renderedDescription.slice(0,4000)||"\u200b").setTimestamp().setFooter({text:guild.name});if(actor)embed.setAuthor({name:actorName,iconURL:auditAvatar(actor)||undefined});const actionAvatar=auditAvatar(actor);if(actionAvatar)embed.setThumbnail(actionAvatar);else if(thumbnailUrl)embed.setThumbnail(thumbnailUrl);const allowed=[actor?.id,...targets.map(x=>x?.id)].filter(Boolean);await channel.send({embeds:[embed],allowedMentions:{parse:[],users:allowed}});}catch(error){console.warn("Audit log failed:",error.message);}
}
const recentModerationLogs=new Map();
const recentAuditEntries=new Map();
function rememberAuditEntry(entry,guild){
  const targetId=entry?.target?.id||entry?.targetId;
  if(!guild?.id||!entry?.executor?.id||!targetId)return;
  const key=String(guild.id)+":"+String(entry.action)+":"+String(targetId);
  const now=Date.now(),items=(recentAuditEntries.get(key)||[]).filter(item=>now-item.createdTimestamp<60000);
  if(!items.some(item=>item.id===entry.id))items.unshift(entry);
  recentAuditEntries.set(key,items.slice(0,8));
  for(const [savedKey,savedItems] of recentAuditEntries)if(!savedItems.length||now-savedItems[0].createdTimestamp>60000)recentAuditEntries.delete(savedKey);
}
function getRecentAuditEntry(guild,type,targetId,matchKeys=[],extraMatch=null){
  const key=String(guild.id)+":"+String(type)+":"+String(targetId),now=Date.now();
  return (recentAuditEntries.get(key)||[]).find(entry=>{
    const age=now-entry.createdTimestamp;
    if(age < -5000 || age > 45000)return false;
    if(matchKeys.length&&!entry.changes?.some(change=>matchKeys.includes(change.key)))return false;
    if(extraMatch&&!extraMatch(entry))return false;
    return true;
  })||null;
}
function sendModerationLogOnce(guild,eventKey,auditId,title,description,color,actor,thumbnailUrl,targets=[]){
  const key=String(guild.id)+":"+String(eventKey)+":"+String(auditId||"");
  const now=Date.now();
  for(const [savedKey,time] of recentModerationLogs)if(now-time>30000)recentModerationLogs.delete(savedKey);
  if(recentModerationLogs.has(key))return;
  recentModerationLogs.set(key,now);
  sendAuditLog(guild,eventKey,title,description,color,actor,thumbnailUrl,targets);
}
async function findAuditEntry(guild,type,targetId,matchKeys=[],extraMatch=null){
  const cached=getRecentAuditEntry(guild,type,targetId,matchKeys,extraMatch);
  if(cached)return cached;
  for(let attempt=0;attempt<12;attempt++){
    try{
      const logs=await guild.fetchAuditLogs({type,limit:25});
      for(const item of logs.entries.values())rememberAuditEntry(item,guild);
      const now=Date.now();
      const entry=logs.entries
        .filter(e=>e.action===type&&String(e.target?.id||e.targetId||"")===String(targetId)&&now-e.createdTimestamp>=-5000&&now-e.createdTimestamp<=45000&&(!matchKeys.length||e.changes?.some(c=>matchKeys.includes(c.key)))&&(!extraMatch||extraMatch(e))&&e.executor?.id)
        .sort((a,b)=>b.createdTimestamp-a.createdTimestamp)[0];
      if(entry)return entry;
    }catch(error){
      const missingAuditPermission=Number(error?.code)===50013||/missing permissions|missing access/i.test(String(error?.message||""));
      console.warn("Could not read audit actor:",{guildId:guild.id,type,targetId,reason:missingAuditPermission?"Bot needs View Audit Log permission":error.message});
      return null;
    }
    if(attempt<11)await new Promise(resolve=>setTimeout(resolve,500));
  }
  console.warn("Audit actor unavailable after retry:",{guildId:guild.id,type,targetId});
  return null;
}
async function findAuditActor(guild,type,targetId,matchKeys=[]){return (await findAuditEntry(guild,type,targetId,matchKeys))?.executor||null;}
// Role audit events are logged from guildAuditLogEntryCreate below so the executor comes directly from the event.
client.on("guildUpdate",async(oldGuild,newGuild)=>{const changes=[];for(const [key,label] of [["name","Server name"],["description","Description"],["verificationLevel","Verification level"],["explicitContentFilter","Content filter"],["preferredLocale","Preferred locale"],["icon","Server icon"],["banner","Banner"]])if(oldGuild[key]!==newGuild[key])changes.push(label+" changed");if(changes.length){const actor=await findAuditActor(newGuild,AuditLogEvent.GuildUpdate,newGuild.id);sendAuditLog(newGuild,"serverUpdate","Server updated",changes.join("\n")+"\nChanged by: "+auditMention(actor),0x5865F2,actor,newGuild.iconURL?.({size:128})||auditAvatar(actor));}});
client.on("guildMemberAdd",member=>sendAuditLog(member.guild,"memberJoin","Member joined",auditMention(member.user)+" joined the server.",0x42C99A,member.user,auditAvatar(member.user),[member.user]));
client.on("guildMemberRemove",async member=>{
  const target=member.user||{id:member.id};
  // A ban also emits guildMemberRemove. Check both moderation actions before
  // treating the departure as a voluntary leave.
  const kickEntry=await findAuditEntry(member.guild,AuditLogEvent.MemberKick,member.id);
  if(kickEntry){
    sendModerationLogOnce(member.guild,"memberKick","kick:"+member.id,"Member kicked","Moderator: "+auditMention(kickEntry.executor)+"\nMember: "+auditMention(target)+"\nReason: "+(kickEntry.reason||"No reason provided"),0xF17B86,kickEntry.executor,auditAvatar(target),[kickEntry.executor,target]);
    return;
  }
  const banEntry=await findAuditEntry(member.guild,AuditLogEvent.MemberBanAdd,member.id);
  if(banEntry){
    sendModerationLogOnce(member.guild,"memberBan","ban-add:"+member.id,"Member banned","Moderator: "+auditMention(banEntry.executor)+"\nMember: "+auditMention(target)+"\nReason: "+(banEntry.reason||"No reason provided"),0xF17B86,banEntry.executor,auditAvatar(target),[banEntry.executor,target]);
    return;
  }
  sendAuditLog(member.guild,"memberLeave","Member left",auditMention(target)+" left the server.",0xF17B86,target,auditAvatar(target),[target]);
});
client.on("guildMemberUpdate",async(oldMember,newMember)=>{const actor=await findAuditActor(newMember.guild,AuditLogEvent.MemberUpdate,newMember.id);if(oldMember.nickname!==newMember.nickname)sendAuditLog(newMember.guild,"memberNickname","Nickname changed","Member: "+auditMention(newMember.user)+"\nBefore: "+(oldMember.nickname||"None")+"\nAfter: "+(newMember.nickname||"None")+"\nChanged by: "+auditMention(actor),0x5865F2,actor,auditAvatar(newMember.user),[newMember.user]);if(oldMember.avatar!==newMember.avatar)sendAuditLog(newMember.guild,"memberAvatar","Member avatar updated","Member: "+auditMention(newMember.user)+" updated their server avatar.\nChanged by: "+auditMention(actor),0x5865F2,actor,auditAvatar(newMember.user),[newMember.user]);if(oldMember.pending!==newMember.pending)sendAuditLog(newMember.guild,"memberUpdate","Member screening updated","Member: "+auditMention(newMember.user)+" "+(newMember.pending?"entered":"completed")+" membership screening.",0x5865F2,actor,auditAvatar(newMember.user),[newMember.user]);const added=newMember.roles.cache.filter(role=>!oldMember.roles.cache.has(role.id)),removed=oldMember.roles.cache.filter(role=>!newMember.roles.cache.has(role.id));if(added.size||removed.size)sendAuditLog(newMember.guild,"memberRoleUpdate","Member roles updated","Member: "+auditMention(newMember.user)+"\nAdded: "+(added.map(role=>role.name).join(", ")||"None")+"\nRemoved: "+(removed.map(role=>role.name).join(", ")||"None")+"\nChanged by: "+auditMention(actor),0x5865F2,actor,auditAvatar(newMember.user),[actor,newMember.user]);if(!oldMember.premiumSince&&newMember.premiumSince)sendAuditLog(newMember.guild,"memberBoost","Server boosted","Member: "+auditMention(newMember.user)+" started boosting the server.",0xF47FFF,newMember.user,auditAvatar(newMember.user),[newMember.user]);if(oldMember.premiumSince&&!newMember.premiumSince)sendAuditLog(newMember.guild,"memberUnboost","Boost ended","Member: "+auditMention(newMember.user)+" stopped boosting the server.",0xF17B86,newMember.user,auditAvatar(newMember.user),[newMember.user]);});
async function findVoiceAction(guild,targetId,key,newValue){
  // Voice-state gateway updates can arrive before Discord exposes the
  // corresponding member-update audit entry. Retry longer and compare
  // boolean values defensively across discord.js/API representations.
  for(let attempt=0;attempt<15;attempt++){
    try{
      const cached=getRecentAuditEntry(guild,AuditLogEvent.MemberUpdate,targetId,[key],entry=>entry.changes?.some(change=>change.key===key&&(newValue===undefined||change.new===newValue||String(change.new)===String(newValue))));
      if(cached?.executor)return cached;
      const logs=await guild.fetchAuditLogs({type:AuditLogEvent.MemberUpdate,limit:25});
      for(const item of logs.entries.values())rememberAuditEntry(item,guild);
      const now=Date.now();
      const entry=logs.entries
        .filter(e=>e.action===AuditLogEvent.MemberUpdate&&String(e.target?.id||e.targetId||"")===String(targetId)&&now-e.createdTimestamp>=-5000&&now-e.createdTimestamp<=45000&&e.changes?.some(change=>change.key===key&&(newValue===undefined||change.new===newValue||String(change.new)===String(newValue)))&&e.executor?.id)
        .sort((a,b)=>b.createdTimestamp-a.createdTimestamp)[0];
      if(entry)return entry;
    }catch(error){console.warn("Voice audit lookup failed:",error.message);}
    if(attempt<14)await new Promise(resolve=>setTimeout(resolve,500));
  }
  console.warn("Voice audit actor unavailable:",{guildId:guild.id,targetId,key});
  return null;
}
client.on("voiceStateUpdate",async(oldState,newState)=>{
  const guild=newState.guild||oldState.guild,member=newState.member||oldState.member;
  if(!guild||!member)return;
  const oldId=oldState.channelId,newId=newState.channelId,user=member.user;
  if(!oldId&&newId)sendAuditLog(guild,"voiceJoin","Joined voice channel",auditMention(user)+" joined <#"+newId+">.",0x42C99A,user,auditAvatar(user),[user]);
  else if(oldId&&!newId){
    const entry=await findAuditEntry(guild,AuditLogEvent.MemberDisconnect,member.id);
    const actor=entry?.executor||null;
    sendAuditLog(guild,"voiceLeave","Left voice channel",(actor?"Disconnected by: "+auditMention(actor)+"\n":"Disconnected by: Not available (audit log)\n")+ "Member: "+auditMention(user)+"\nVoice channel: <#"+oldId+">",0xF17B86,actor,auditAvatar(user),[actor,user]);
  }else if(oldId&&newId&&oldId!==newId){
    let actor=null,entry=null;
    // Match the moved member first. Some Discord audit-log payloads omit
    // extra.channel, so only reject a destination when it is explicitly present
    // and conflicts with the observed destination.
    for(let attempt=0;attempt<15&&!entry;attempt++){
      try{
        const logs=await guild.fetchAuditLogs({type:AuditLogEvent.MemberMove,limit:25});
        entry=logs.entries
          .filter(e=>String(e.target?.id||"")===String(member.id)&&Date.now()-e.createdTimestamp<30000&&(!e.extra?.channel?.id||String(e.extra.channel.id)===String(newId)))
          .sort((a,b)=>b.createdTimestamp-a.createdTimestamp)[0]||null;
        actor=entry?.executor||null;
      }catch(error){console.warn("Voice move audit lookup failed:",error.message);}
      if(!actor&&attempt<14)await new Promise(resolve=>setTimeout(resolve,500));
    }
    const movedBy=actor?"Moved by: "+auditMention(actor):"Moved by: Not available (audit-log entry not found)";
    sendAuditLog(guild,"voiceMove","Moved voice channel",movedBy+"\nMember: "+auditMention(user)+"\nFrom: <#"+oldId+">\nTo: <#"+newId+">",0x5865F2,actor,auditAvatar(user),[actor,user]);
  }
  if(oldState.serverMute!==newState.serverMute){
    const entry=await findVoiceAction(guild,member.id,"mute",newState.serverMute),actor=entry?.executor||null;
    sendAuditLog(guild,"voiceMute",newState.serverMute?"Server muted":"Server unmuted",(actor?"Moderator: "+auditMention(actor):"Moderator unavailable (Discord audit entry not found)")+" "+(newState.serverMute?"muted ":"unmuted ")+auditMention(user)+"\nAffected member: "+auditMention(user)+"\nVoice channel: "+(newId?"<#"+newId+">":"<unknown>"),0xF0B44C,actor,auditAvatar(user),[actor,user]);
  }
  if(oldState.serverDeaf!==newState.serverDeaf){
    const entry=await findVoiceAction(guild,member.id,"deaf",newState.serverDeaf),actor=entry?.executor||null;
    sendAuditLog(guild,"voiceDeafen",newState.serverDeaf?"Server deafened":"Server undeafened",(actor?"Moderator: "+auditMention(actor):"Moderator unavailable (Discord audit entry not found)")+" "+(newState.serverDeaf?"deafened ":"undeafened ")+auditMention(user)+"\nAffected member: "+auditMention(user)+"\nVoice channel: "+(newId?"<#"+newId+">":"<unknown>"),0xF0B44C,actor,auditAvatar(user),[actor,user]);
  }
  if(oldState.selfMute!==newState.selfMute)sendAuditLog(guild,"voiceSelfMute",newState.selfMute?"Mic muted":"Mic unmuted","Member: "+auditMention(user)+" changed their own microphone mute.",0x5865F2,user,auditAvatar(user),[user]);
  if(oldState.selfDeaf!==newState.selfDeaf)sendAuditLog(guild,"voiceSelfDeafen",newState.selfDeaf?"Self deafened":"Self undeafened","Member: "+auditMention(user)+" changed their own self-deafen.",0x5865F2,user,auditAvatar(user),[user]);
  // Camera and screen-share events are intentionally not part of Logging.
});
client.on("guildBanAdd",async ban=>{
  const entry=await findAuditEntry(ban.guild,AuditLogEvent.MemberBanAdd,ban.user.id);const actor=entry?.executor||null;
  sendModerationLogOnce(ban.guild,"memberBan","ban-add:"+ban.user.id,"Member banned",(actor?"Moderator: "+auditMention(actor)+" banned ":"Moderator unavailable; banned ")+auditMention(ban.user)+"\nMember: "+auditMention(ban.user)+"\nReason: "+(entry?.reason||"No reason provided."),0xF17B86,actor||null,auditAvatar(ban.user),[actor,ban.user]);
});
client.on("guildBanRemove",async ban=>{
  const entry=await findAuditEntry(ban.guild,AuditLogEvent.MemberBanRemove,ban.user.id);const actor=entry?.executor||null;
  sendModerationLogOnce(ban.guild,"memberUnban","ban-remove:"+ban.user.id,"Member unbanned",(actor?"Moderator: "+auditMention(actor)+" unbanned ":"Moderator unavailable; unbanned ")+auditMention(ban.user)+"\nMember: "+auditMention(ban.user)+"\nReason: "+(entry?.reason||"No reason provided."),0x42C99A,actor||null,auditAvatar(ban.user),[actor,ban.user]);
});
client.on("guildAuditLogEntryCreate",async(entry,guild)=>{
  rememberAuditEntry(entry,guild);
  const target=entry.target,actor=entry.executor,reason=entry.reason||"No reason provided",targetId=target?.id||entry.targetId,targetMember=targetId?await guild.members.fetch(targetId).catch(()=>null):null,targetText=targetMember?auditMention(targetMember.user):targetId?"<@"+targetId+">":"Unknown";
  if(entry.action===AuditLogEvent.RoleCreate){
    const roleId=String(targetId||"");
    const roleLabel=(roleId?"<@&"+roleId+"> ":"")+(target?.name?"**"+target.name+"**":"**Role**");
    sendAuditLog(guild,"roleCreate","Role created","Role: "+roleLabel+"\nCreated by: "+auditMention(actor),0x42C99A,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.RoleDelete){
    const roleId=String(targetId||"");
    const roleLabel=(roleId?"<@&"+roleId+"> ":"")+(target?.name?"**"+target.name+"**":"**Deleted role**");
    sendAuditLog(guild,"roleDelete","Role deleted","Role: "+roleLabel+"\nDeleted by: "+auditMention(actor),0xF17B86,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.RoleUpdate){
    const roleId=String(targetId||"");
    const roleLabel=(roleId?"<@&"+roleId+"> ":"")+(target?.name?"**"+target.name+"**":"**Role**");
    const changes=(entry.changes||[]).map(change=>({name:"Name",color:"Colour",hoist:"Displayed separately",mentionable:"Mentionable",permissions:"Permissions",icon:"Role icon"}[change.key]||change.key+" changed"));
    sendAuditLog(guild,"roleUpdate","Role updated","Role: "+roleLabel+"\n"+(changes.join("\n")||"Role settings changed")+"\nChanged by: "+auditMention(actor),0x5865F2,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.ChannelCreate){
    sendAuditLog(guild,"channelCreate","Channel created","Channel: "+(targetId?"<#"+targetId+">":"Unknown")+"\nCreated by: "+auditMention(actor),0x42C99A,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.ChannelDelete){
    sendAuditLog(guild,"channelDelete","Channel deleted","Channel: "+(target?.name?"**"+target.name+"**":targetId?"<#"+targetId+">":"Unknown")+"\nDeleted by: "+auditMention(actor),0xF17B86,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.ChannelUpdate){
    const channelChanges=(entry.changes||[]).map(change=>({name:"Name",type:"Type",topic:"Topic",position:"Position",parent_id:"Category",nsfw:"Age restriction",rate_limit_per_user:"Slowmode",bitrate:"Bitrate",user_limit:"User limit"}[change.key]||change.key+" changed"));
    sendAuditLog(guild,"channelUpdate","Channel updated","Channel: "+(targetId?"<#"+targetId+">":"Unknown")+"\n"+(channelChanges.join("\n")||"Channel settings changed")+"\nChanged by: "+auditMention(actor),0x5865F2,actor,auditAvatar(actor),[actor]);
  }else if(entry.action===AuditLogEvent.MemberKick)sendModerationLogOnce(guild,"memberKick","kick:"+targetId,"Member kicked","Moderator: "+auditMention(actor)+"\nMember: "+targetText+"\nReason: "+reason,0xF17B86,actor,auditAvatar(targetMember?.user||actor),[actor,targetMember?.user||{id:targetId}]);
  else if(entry.action===AuditLogEvent.MemberBanAdd)sendModerationLogOnce(guild,"memberBan","ban-add:"+targetId,"Member banned","Moderator: "+auditMention(actor)+"\nMember: "+targetText+"\nReason: "+reason,0xF17B86,actor,auditAvatar(targetMember?.user||actor),[actor,targetMember?.user||{id:targetId}]);
  else if(entry.action===AuditLogEvent.MemberBanRemove)sendModerationLogOnce(guild,"memberUnban","ban-remove:"+targetId,"Member unbanned","Moderator: "+auditMention(actor)+"\nMember: "+targetText+"\nReason: "+reason,0x42C99A,actor,auditAvatar(targetMember?.user||actor),[actor,targetMember?.user||{id:targetId}]);
  else if(entry.action===AuditLogEvent.MemberUpdate&&entry.changes?.some(c=>c.key==="communication_disabled_until"))sendAuditLog(guild,"memberTimeout","Member timeout updated","Moderator: "+auditMention(actor)+"\nMember: "+targetText+"\nReason: "+reason,0xF0B44C,actor,auditAvatar(targetMember?.user||actor),[actor,targetMember?.user||{id:targetId}]);
});
// Keep a short in-memory snapshot of messages while the bot is online. Discord
// cannot fetch a deleted partial message, so the delete event must use this cache.
const deletedMessageSnapshots = new Map();
const MAX_DELETED_MESSAGE_SNAPSHOTS = 10000;
client.on("messageCreate", message => {
  if (!message.guild || message.author?.bot) return;
  deletedMessageSnapshots.set(message.id, {
    content: String(message.content || ""),
    author: message.author || null,
    channelId: message.channelId,
    guildId: message.guild.id,
    createdTimestamp: message.createdTimestamp
  });
  while (deletedMessageSnapshots.size > MAX_DELETED_MESSAGE_SNAPSHOTS) {
    deletedMessageSnapshots.delete(deletedMessageSnapshots.keys().next().value);
  }
});
client.on("messageDelete",async message=>{
  const guild=message.guild||message.channel?.guild;
  if(!guild)return;
  const snapshot=deletedMessageSnapshots.get(message.id)||null;
  deletedMessageSnapshots.delete(message.id);
  let resolved=message;
  if(message.partial&&!snapshot)resolved=await message.fetch().catch(()=>message);
  const user=snapshot?.author||resolved.author||message.author||null;
  if(user?.bot)return;
  const content=snapshot?.content??resolved.content??"";
  let deleter=null;
  for(let attempt=0;attempt<8&&!deleter;attempt++){
    try{
      const entry=await findAuditEntry(
        guild,
        AuditLogEvent.MessageDelete,
        user?.id,
        [],
        auditEntry=>!auditEntry.extra?.channel?.id||String(auditEntry.extra.channel.id)===String(message.channelId||resolved.channelId)
      );
      deleter=entry?.executor||null;
    }catch(error){console.warn("Message-delete actor lookup failed:",error.message);break;}
    if(!deleter&&attempt<7)await new Promise(resolve=>setTimeout(resolve,400));
  }
  const deletedBy=deleter?"Deleted by: "+auditMention(deleter):"Deleted by: Moderator not identified (no matching audit-log entry)";
  const channelId=message.channelId||resolved.channelId;
  const description=deletedBy+"\nAuthor: "+auditMention(user)+"\nChannel: <#"+channelId+">\nContent: "+(content||"Message content unavailable");
  sendAuditLog(guild,"messageDelete","Message deleted",description,0xF17B86,deleter,auditAvatar(user),[deleter,user]);
});
client.on("messageUpdate",async(oldMessage,newMessage)=>{
  try{
    let message=newMessage;
    if(message.partial)message=await message.fetch().catch(error=>{console.warn("Edited message fetch failed:",error.message);return newMessage;});
    const guild=message.guild||message.channel?.guild||oldMessage.guild||oldMessage.channel?.guild;
    if(!guild)return;
    const user=message.author||newMessage.author||oldMessage.author;
    if(!user||user.bot)return;
    const beforeContent=oldMessage.partial?"Previous content unavailable (message was not cached)":String(oldMessage.content||"");
    const afterContent=String(message.content??newMessage.content??"");
    const beforeAttachments=oldMessage.attachments?.map(a=>a.id).sort().join(",")||"";
    const afterAttachments=message.attachments?.map(a=>a.id).sort().join(",")||"";
    if(beforeContent===afterContent&&beforeAttachments===afterAttachments)return;
    const channelId=message.channelId||newMessage.channelId||oldMessage.channelId;
    const description="Author: "+auditMention(user)+"\nChannel: <#"+channelId+">\nBefore:\n"+(beforeContent||"(empty message)")+"\nAfter:\n"+(afterContent||"(empty message)");
    sendAuditLog(guild,"messageUpdate","Message edited",description.slice(0,3900),0x5865F2,user,auditAvatar(user),[user]);
  }catch(error){console.warn("Message edit logging failed:",error.message);}
});
client.on("messageDeleteBulk",async(messages,channel)=>{
  if(!channel.guild)return;
  let actor=null,entry=null;
  for(let attempt=0;attempt<5&&!entry;attempt++){
    try{
      const logs=await channel.guild.fetchAuditLogs({type:AuditLogEvent.MessageBulkDelete,limit:10});
      entry=logs.entries.filter(e=>String(e.target?.id||"")===String(channel.id)&&Date.now()-e.createdTimestamp<15000).sort((a,b)=>b.createdTimestamp-a.createdTimestamp)[0]||null;
      actor=entry?.executor||null;
    }catch(error){console.warn("Bulk message-delete actor lookup failed:",error.message);break;}
    if(!entry&&attempt<4)await new Promise(resolve=>setTimeout(resolve,400));
  }
  sendAuditLog(channel.guild,"messageBulkDelete","Bulk messages deleted",(actor?"Deleted by: "+auditMention(actor)+"\n":"Deleted by: Not available (audit log)\n")+messages.size+" messages were deleted in <#"+channel.id+">.",0xF17B86,actor,auditAvatar(actor),[actor]);
});
client.on("channelPinsUpdate",async channel=>{if(!channel.guild)return;const actor=await findAuditActor(channel.guild,AuditLogEvent.MessagePin,channel.id);sendAuditLog(channel.guild,"messagePin","Message pins updated","Pins changed in <#"+channel.id+"> by "+auditMention(actor),0x5865F2,actor,auditAvatar(actor));});

const recentMessages = new Map();
function pruneRecentMessages(now = Date.now()) {
  for (const [key, entries] of recentMessages) {
    const newest = entries.reduce((max, item) => Math.max(max, typeof item === "number" ? item : Number(item.time) || 0), 0);
    if (!newest || now - newest > 30000) recentMessages.delete(key);
  }
  while (recentMessages.size > 10000) recentMessages.delete(recentMessages.keys().next().value);
}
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
    ["mentions", () => message.mentions.users.size + message.mentions.roles.size],
    ["attachments", () => message.attachments.size],
    ["emojis", () => (content.match(/<a?:\w+:\d+>|[\u{1F300}-\u{1FAFF}]/gu)||[]).length],
    ["lines", () => content.split(/\r?\n/).length],
    ["caps", () => { const letters=content.replace(/[^A-Za-z]/g,"");return letters.length?content.replace(/[^A-Z]/g,"").length/letters.length*100:0; }],
    ["words", () => content.toLowerCase()],
    ["links", () => /(?:https?:\/\/|www\.|discord\.gg\/|discord(?:app)?\.com\/invite\/|(?:^|\s)[a-z0-9.-]+\.(?:com|net|org|gg|io|co|me|dev|app)(?:\/\S*)?)/i.test(content)]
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

const levelCooldowns=new Map();
function pruneTimedMap(map, now = Date.now(), maxAge = 86400000, maxSize = 50000) {
  for (const [key, value] of map) if (!Number.isFinite(Number(value)) || now - Number(value) > maxAge) map.delete(key);
  while (map.size > maxSize) map.delete(map.keys().next().value);
}
function xpNext(level){return 100+level*level*50;}
async function makeRankCard(member,data,cfg={},requireBackground=false){
 const W=1920,H=1080,themes={aurora:["#182d5c","#7353bd"],sunset:["#8e3e61","#ed9a4d"],midnight:["#101827","#34445d"],emerald:["#07534e","#30a878"]},colors=themes[cfg.template]||themes.aurora,canvas=createCanvas(W,H),ctx=canvas.getContext("2d");
 const baseGradient=ctx.createLinearGradient(0,0,W,H);baseGradient.addColorStop(0,colors[0]);baseGradient.addColorStop(1,colors[1]);ctx.fillStyle=baseGradient;ctx.fillRect(0,0,W,H);let backgroundDrawn=false;if(typeof cfg.backgroundImage==="string"&&/^https:\/\//i.test(cfg.backgroundImage)){try{const u=new URL(cfg.backgroundImage);if(!["localhost","127.0.0.1","0.0.0.0"].includes(u.hostname)){const response=await fetch(u.href,{headers:{"User-Agent":"Mozilla/5.0","Accept":"image/avif,image/webp,image/png,image/jpeg,image/gif"},signal:AbortSignal.timeout(12000)});if(!response.ok)throw new Error("Background image server returned HTTP "+response.status);const type=String(response.headers.get("content-type")||"").toLowerCase();if(!type.startsWith("image/"))throw new Error("Selected background URL did not return an image.");const bytes=Buffer.from(await response.arrayBuffer());if(bytes.length>8*1024*1024)throw new Error("Selected background image is larger than 8 MB.");const bg=await loadImage(bytes);const fit=Math.min(W/bg.width,H/bg.height),drawW=bg.width*fit,drawH=bg.height*fit;ctx.drawImage(bg,(W-drawW)/2,(H-drawH)/2,drawW,drawH);backgroundDrawn=true;}}catch(e){console.warn("Level card background could not load:",e.message);}}
 if(requireBackground&&cfg.backgroundImage&&!backgroundDrawn)throw new Error("Selected background image could not be loaded. Choose another image or use a direct HTTPS image URL.");
 if(!backgroundDrawn){const gradient=ctx.createLinearGradient(0,0,W,H);gradient.addColorStop(0,colors[0]);gradient.addColorStop(1,colors[1]);ctx.fillStyle=gradient;ctx.fillRect(0,0,W,H);}
 if(cfg.overlay==="dark"||cfg.overlay==="light"){ctx.fillStyle=cfg.overlay==="dark"?"rgba(0,0,0,1)":"rgba(255,255,255,1)";ctx.globalAlpha=Math.max(0,Math.min(100,Number(cfg.overlayOpacity??35)))/100;ctx.fillRect(0,0,W,H);ctx.globalAlpha=1;}
 const layout=cfg.layout==="right"?"right":"left",avatarX=layout==="right"?1640:280,textX=layout==="right"?260:560,textWidth=820,avatarY=540,avatarRadius=Math.max(50,Math.min(270,(Number(cfg.avatarSize)||470)/2));
 try{const avatar=await loadImage(member.displayAvatarURL({extension:"png",size:1024}));ctx.save();ctx.beginPath();ctx.arc(avatarX,avatarY,avatarRadius,0,Math.PI*2);ctx.clip();ctx.drawImage(avatar,avatarX-avatarRadius,avatarY-avatarRadius,avatarRadius*2,avatarRadius*2);ctx.restore();ctx.lineWidth=24;ctx.strokeStyle="rgba(255,255,255,.92)";ctx.beginPath();ctx.arc(avatarX,avatarY,avatarRadius+12,0,Math.PI*2);ctx.stroke();}catch(error){console.warn("Level card avatar could not load:",error.message);}
 const font=await ensureDynamicWelcomeFont(/^[a-zA-Z0-9 ,_-]{1,40}$/.test(cfg.font||"Arial")?cfg.font:"Arial"),scale=Math.max(.5,Math.min(1.8,Number(cfg.textSize)||1)),color=cfg.textColor||"#ffffff",username=String(member.displayName||member.user.globalName||member.user.username||"Member").slice(0,28);
 ctx.save();ctx.textAlign="left";ctx.shadowColor="rgba(0,0,0,.4)";ctx.shadowBlur=14;ctx.fillStyle=color;ctx.font="900 "+Math.round(86*scale)+"px "+font;ctx.fillText(username,textX,420,textWidth);
 ctx.shadowBlur=0;ctx.font="bold "+Math.round(58*scale)+"px "+font;ctx.fillStyle=cfg.rankColor||color;ctx.textAlign="left";ctx.fillText("RANK "+(Number(data.rank)>0?"#"+String(Number(data.rank)).padStart(2,"0"):"—"),textX,570,textWidth);
 ctx.font="bold "+Math.round(58*scale)+"px "+font;ctx.fillStyle=color;ctx.textAlign="right";ctx.fillText("LEVEL "+Number(data.level||0),textX+textWidth,570,textWidth);
 const next=xpNext(Number(data.level)||0),xp=Math.max(0,Number(data.xp)||0),barX=textX,barWidth=textWidth,barY=665,barHeight=50;ctx.fillStyle=cfg.xpBgColor||"#29334a";ctx.beginPath();ctx.roundRect(barX,barY,barWidth,barHeight,25);ctx.fill();ctx.fillStyle=cfg.xpColor||"#7c8cff";ctx.beginPath();ctx.roundRect(barX,barY,barWidth*Math.min(1,xp/Math.max(1,next)),barHeight,25);ctx.fill();ctx.fillStyle=color;ctx.font="bold "+Math.round(48*scale)+"px "+font;ctx.textAlign="left";ctx.fillText(xp.toLocaleString()+" / "+next.toLocaleString()+" XP",barX,785,textWidth);ctx.restore();
 return new AttachmentBuilder(canvas.toBuffer("image/png"),{name:"rank-card.png"});
}
function ensureLevelProgress(data){
 data.level=Math.max(0,Number(data.level)||0);data.xp=Math.max(0,Number(data.xp)||0);
 if(!Number.isFinite(Number(data.totalXp)))data.totalXp=leaderboardTotalXp(data);
 data.chatXp=Math.max(0,Number(data.chatXp)||0);data.voiceXp=Math.max(0,Number(data.voiceXp)||0);
 return data;
}
function getLevelRank(settings,userId){
 const members=settings?.levelingMembers||{};
 const rows=Object.entries(members).map(([id,raw])=>({id,totalXp:leaderboardTotalXp(ensureLevelProgress({...raw}))}));
 rows.sort((a,b)=>b.totalXp-a.totalXp||a.id.localeCompare(b.id));
 const index=rows.findIndex(row=>row.id===String(userId));
 return index<0?0:index+1;
}
async function processLevelMessage(message,settings){
 const cfg=settings.leveling||{};if(!cfg.enabled)return;
 if(Array.isArray(cfg.includeChannels)&&cfg.includeChannels.length&&!cfg.includeChannels.includes(message.channel.id))return;
 if((cfg.excludeChannels||[]).includes(message.channel.id))return;
 const excludedRoles=new Set((cfg.excludeRoles||[]).map(String));
 if(message.member?.roles?.cache?.some(role=>excludedRoles.has(role.id)))return;
 const key=message.guild.id+":"+message.author.id,now=Date.now();if(now-(levelCooldowns.get(key)||0)<(Number(cfg.cooldown)||60)*1000)return;levelCooldowns.set(key,now);
 const members=settings.levelingMembers||{},data=ensureLevelProgress(members[message.author.id]||{xp:0,level:0}),old=Number(data.level)||0;
 const earned=Math.round((15+Math.floor(Math.random()*11))*(Number(cfg.xpRate)||1));data.xp+=earned;data.totalXp+=earned;data.chatXp+=earned;let next=xpNext(data.level);
 while(data.xp>=next){data.xp-=next;data.level++;next=xpNext(data.level);}
 members[message.author.id]=data;settings.levelingMembers=members;data.rank=getLevelRank(settings,message.author.id);
 fetch(dashboardUrl+"/internal/leveling/xp",{method:"POST",headers:{"Content-Type":"application/json","x-bot-sync-secret":syncSecret},body:JSON.stringify({guildId:message.guild.id,userId:message.author.id,xp:data.xp,level:data.level,totalXp:data.totalXp,chatXp:data.chatXp,voiceXp:data.voiceXp}),signal:AbortSignal.timeout(8000)}).catch(e=>console.warn("Level XP sync failed:",e.message));
 if(data.level<=old)return;
 const member=message.member||await message.guild.members.fetch(message.author.id),me=message.guild.members.me||await message.guild.members.fetchMe();
 for(const reward of (cfg.roleRewards||[]).filter(r=>Number(r.level)===data.level)){const role=message.guild.roles.cache.get(String(reward.roleId));if(!role||role.position>=me.roles.highest.position)continue;if(cfg.stackRoles===false){for(const r of cfg.roleRewards||[]){const oldRole=message.guild.roles.cache.get(String(r.roleId));if(oldRole&&oldRole.id!==role.id&&member.roles.cache.has(oldRole.id))await member.roles.remove(oldRole).catch(()=>{});}}await member.roles.add(role).catch(e=>console.warn("Level role failed:",e.message));}
 const channel=cfg.channelId?await message.guild.channels.fetch(cfg.channelId).catch(()=>null):message.channel;if(!channel?.isTextBased())return;
 const text=String(cfg.message||"Congratulations {user}! Level {level}!").replaceAll("{user}","<@"+message.author.id+">").replaceAll("{username}",member.displayName).replaceAll("{level}",String(data.level)).replaceAll("{xp}",String(data.xp)).replaceAll("{server}",message.guild.name);
 const file=await makeRankCard(member,data,cfg);await channel.send({content:text.slice(0,1800),files:[file],allowedMentions:{users:[message.author.id]}});
}

client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot || message.webhookId || !message.content) return;
  const settings = getSettings(message.guild.id);
  try{await processLevelMessage(message,settings);}catch(error){console.error("Leveling error:",error);}
  if (!settings.automodEnabled) return;
  // Trusted staff and administrators bypass automatic filters.
  const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
  if (member && (member.permissions.has("Administrator") || member.permissions.has("ManageMessages"))) return;
  const match = automodReason(message, settings);
  if (!match) return;
  try {
    const me = message.guild.members.me || await message.guild.members.fetchMe();
    const channelPerms = me.permissionsIn(message.channel);
    if (match.action === "timeout") {
      if (!me.permissions.has("ModerateMembers") || !member?.moderatable) {
        console.warn("AutoMod timeout needs Moderate Members and a lower-ranked target in " + message.guild.name);
        return;
      }
      await member.timeout(60_000, "Auto Moderation: " + match.reason);
      if (channelPerms.has("ManageMessages")) await message.delete().catch(()=>{});
    } else if (match.action === "warn") {
      await message.author.send("Your message in " + message.guild.name + " was flagged by Auto Moderation (" + match.reason + ").").catch(()=>{});
    } else {
      if (!channelPerms.has("ManageMessages")) {
        console.warn("AutoMod needs Manage Messages permission in #" + message.channel.name);
        return;
      }
      await message.delete();
    }
    console.log("AutoMod action " + match.action + " for " + match.reason + " in " + message.guild.name);
  } catch (error) {
    console.error("AutoMod action failed:", error.message);
  }
});

const voiceXpAwardedAt=new Map();
async function awardVoiceXp(guild,member,settings){
 const cfg=settings.leveling||{};if(!cfg.enabled||!cfg.voiceXp||!member||member.user.bot)return;
 const state=member.voice;if(!state?.channelId||state.channelId===guild.afkChannelId||state.selfDeaf||state.serverDeaf||state.selfMute||state.serverMute)return;
 const channel=state.channel;if(!channel)return;const humans=channel.members.filter(m=>!m.user.bot&&!m.voice.selfDeaf&&!m.voice.serverDeaf);if(humans.size<2)return;
 const excluded=new Set((cfg.excludeRoles||[]).map(String));if(member.roles.cache.some(r=>excluded.has(r.id)))return;
 const key=guild.id+":"+member.id,now=Date.now();if(now-(voiceXpAwardedAt.get(key)||0)<55000)return;voiceXpAwardedAt.set(key,now);
 const members=settings.levelingMembers||{},data=ensureLevelProgress(members[member.id]||{xp:0,level:0}),old=Number(data.level)||0;const earned=Math.round((8+Math.floor(Math.random()*5))*(Number(cfg.xpRate)||1));data.xp+=earned;data.totalXp+=earned;data.voiceXp+=earned;let next=xpNext(data.level);while(data.xp>=next){data.xp-=next;data.level++;next=xpNext(data.level);}members[member.id]=data;settings.levelingMembers=members;
 fetch(dashboardUrl+"/internal/leveling/xp",{method:"POST",headers:{"Content-Type":"application/json","x-bot-sync-secret":syncSecret},body:JSON.stringify({guildId:guild.id,userId:member.id,xp:data.xp,level:data.level,totalXp:data.totalXp,chatXp:data.chatXp,voiceXp:data.voiceXp}),signal:AbortSignal.timeout(8000)}).catch(e=>console.warn("Voice XP sync failed:",e.message));
 if(data.level<=old)return;const me=guild.members.me||await guild.members.fetchMe();for(const reward of (cfg.roleRewards||[]).filter(r=>Number(r.level)===data.level)){const role=guild.roles.cache.get(String(reward.roleId));if(!role||role.position>=me.roles.highest.position)continue;if(cfg.stackRoles===false){for(const r of cfg.roleRewards||[]){const oldRole=guild.roles.cache.get(String(r.roleId));if(oldRole&&oldRole.id!==role.id&&member.roles.cache.has(oldRole.id))await member.roles.remove(oldRole).catch(()=>{});}}await member.roles.add(role).catch(e=>console.warn("Voice level role failed:",e.message));}
 const target=cfg.channelId?await guild.channels.fetch(cfg.channelId).catch(()=>null):channel;if(target?.isTextBased()){const file=await makeRankCard(member,data,cfg),msg=String(cfg.message||"Congratulations {user}! Level {level}!").replaceAll("{user}","<@"+member.id+">").replaceAll("{username}",member.displayName).replaceAll("{level}",String(data.level)).replaceAll("{xp}",String(data.xp)).replaceAll("{server}",guild.name);await target.send({content:msg.slice(0,1800),files:[file],allowedMentions:{users:[member.id]}});}
}
client.on("voiceStateUpdate",async(oldState,newState)=>{const guild=newState.guild||oldState.guild;if(!guild)return;try{await awardVoiceXp(guild,newState.member||oldState.member,getSettings(guild.id));}catch(error){console.error("Voice XP error:",error);}});

client.on("guildMemberRemove", member => {
 const settings=getSettings(member.guild.id),cfg=settings.leveling||{};
 if(!cfg.resetOnLeave)return;
 fetch(dashboardUrl+"/internal/leveling/xp",{method:"POST",headers:{"Content-Type":"application/json","x-bot-sync-secret":syncSecret},body:JSON.stringify({guildId:member.guild.id,userId:member.id,xp:0,level:0,totalXp:0,chatXp:0,voiceXp:0}),signal:AbortSignal.timeout(8000)}).catch(e=>console.warn("Level reset on leave failed:",e.message));
});
client.on("error", error => console.error("Discord client error:", error));
client.on("warn", warning => console.warn("Discord warning:", warning));
client.on("debug", info => {
  const safeInfo = String(info).replace(/(Provided token:\s*)\S+/i, "$1[redacted]");
  console.log("Discord debug:", safeInfo);
});
client.rest.on("rateLimited", info => console.warn("Discord REST rate limited:", info));
client.rest.on("invalidRequestWarning", warning => console.error("Discord invalid-request threshold warning:", {
 count: warning.count,
 remainingTime: warning.remainingTime
}));
client.on("shardConnecting", id => console.log("Discord Gateway connecting; shard:", id));
client.on("shardReady", (id, unavailableGuilds) => console.log("Discord Gateway shard ready:", id, "unavailable guilds:", unavailableGuilds?.size || 0));
client.on("shardReconnecting", id => console.warn("Discord Gateway reconnecting; shard:", id));
client.on("shardDisconnect", (event, id) => console.error("Discord Gateway disconnected; shard:", id, "code:", event?.code, "reason:", event?.reason?.toString?.() || "none"));
client.on("shardError", (error, id) => console.error("Discord Gateway shard error; shard:", id, error));
client.on("shardResume", (id, replayedEvents) => console.log("Discord Gateway session resumed; shard:", id, "replayed events:", replayedEvents));

app.get("/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "online", botReady: client.isReady(), gatewayStatus: client.ws.status, guildCount: client.guilds.cache.size, discordStartupState, discordRetryAfter });
});
app.get("/", (req, res) => res.send("Vishnu Rajput Bot"));
app.get("/internal/guilds", requireSyncSecret, (req, res) => {
  res.json({
    guilds: client.guilds.cache.map(g => ({ id: g.id, name: g.name, icon: g.icon }))
  });
});
app.get("/internal/guilds/:guildId", requireSyncSecret, async (req, res) => {
  try {
    // The Gateway cache is kept current by Discord events. Use it first so
    // every dashboard settings request does not force another REST lookup.
    const guildId = String(req.params.guildId);
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
    res.set("Cache-Control", "no-store");
    res.json({ id: guild.id, name: guild.name, memberCount: guild.memberCount });
  } catch (error) {
    const code = Number(error?.code || error?.rawError?.code || 0);
    if (code === 10004 || /unknown guild|guild not found/i.test(error.message || "")) {
      return res.status(404).json({ error: "Bot is not in this server." });
    }
    console.error("Guild membership verification failed for " + req.params.guildId + ":", error.message);
    res.status(502).json({ error: "Could not verify bot membership with Discord. Please retry." });
  }
});
app.post("/internal/guilds/:guildId/profile", requireSyncSecret, async (req,res)=>{
  const guild=client.guilds.cache.get(req.params.guildId);
  if(!guild)return res.status(404).json({error:"Bot is not in this server."});
  try{
    const body=req.body||{};
    const payload={};
    if(Object.prototype.hasOwnProperty.call(body,"nick"))payload.nick=body.nick;
    if(Object.prototype.hasOwnProperty.call(body,"bio"))payload.bio=body.bio;
    for(const key of ["avatar","banner"])if(Object.prototype.hasOwnProperty.call(body,key))payload[key]=body[key];
    const response=await fetch(`https://discord.com/api/v10/guilds/${guild.id}/members/@me`,{
      method:"PATCH",
      headers:{"Authorization":`Bot ${token}`,"Content-Type":"application/json"},
      body:JSON.stringify(payload),
      signal:AbortSignal.timeout(15000)
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok){
      const detail=data.message||data.errors&&JSON.stringify(data.errors)||`Discord API returned ${response.status}`;
      return res.status(response.status).json({error:detail});
    }
    res.json({ok:true,nick:data.nick||"",avatar:data.avatar||null,banner:data.banner||null,bio:data.bio||""});
  }catch(error){console.error("Server bot profile update failed:",error);res.status(500).json({error:"Could not update this server's bot profile."});}
});

app.get("/internal/guilds/:guildId/roles", requireSyncSecret, async (req,res)=>{
  const guild=client.guilds.cache.get(req.params.guildId);
  if(!guild)return res.status(404).json({error:"Bot is not in this server."});
  try{
    // Roles arrive with the guild Gateway payload and stay updated by events.
    // Fetch from REST only if the local cache is unexpectedly empty.
    if(!guild.roles.cache.size)await guild.roles.fetch();
    res.json({roles:guild.roles.cache.filter(r=>r.id!==guild.id&&!r.managed).sort((a,b)=>b.position-a.position).map(r=>({id:r.id,name:r.name,position:r.position}))});
  }catch(e){res.status(500).json({error:"Could not load roles."});}
});
app.get("/internal/guilds/:guildId/channels", requireSyncSecret, async (req, res) => {
  try {
    const guildId = String(req.params.guildId);
    // The Gateway GUILD_CREATE payload and channel events maintain this cache.
    // Use it first: forcing a REST refresh on every dashboard open can trigger
    // Discord 429s and make the browser wait until its request deadline expires.
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return res.status(404).json({ error: "Bot is not in this server." });

    const cachedBefore = guild.channels.cache.size;
    const channels = [...guild.channels.cache.values()]
      .filter(ch => ch && (ch.type === 0 || ch.type === 5) && typeof ch.name === "string")
      .map(ch => ({ id: String(ch.id), name: ch.name, type: ch.type }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const diagnostic = {
      count: channels.length,
      source: "gateway-cache",
      cacheSize: guild.channels.cache.size,
      cachedBefore,
      fetchError: ""
    };
    console.log("Channel list for " + guild.name + ":", JSON.stringify(diagnostic));
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({ channels, diagnostic });
  } catch (error) {
    console.error("Channel fetch error for " + req.params.guildId + ":", error.message);
    res.status(502).json({ error: "Could not load server channels: " + error.message });
  }
});
app.post("/internal/guilds/:guildId/test-dm-welcome", requireSyncSecret, async (req,res)=>{
 const guild=client.guilds.cache.get(String(req.params.guildId));if(!guild)return res.status(404).json({error:"Bot is not in this server."});
 try{
  const userId=String(req.body?.userId||"");if(!/^\d{17,20}$/.test(userId))return res.status(400).json({error:"Could not identify the signed-in Discord account."});
  const member=guild.members.cache.get(userId)||await guild.members.fetch(userId).catch(()=>null);if(!member)return res.status(400).json({error:"The signed-in Discord account must be a member of this server to receive this test DM."});
  const settings=req.body?.settings||{},vars=welcomeVariableValues(guild,member,null,userId),cfg=settings.dmWelcomeEmbedConfig||{},files=[];if(cfg.dynamicImageEnabled)files.push(await createDynamicWelcomeImage(member,vars,{dynamicImageBackground:cfg.dynamicImageBackground,dynamicImageDesign:cfg.dynamicImageDesign||{},headingText:cfg.dynamicImageDesign?.headingText||"WELCOME TO THE SERVER"}));
  const content=applyWelcomeVariables(settings.dmWelcomeMessage||"Welcome to ${guildname}, ${username}!",vars).slice(0,2000);
  if(settings.dmWelcomeEmbed!==false){
   const color=/^#[0-9a-fA-F]{6}$/.test(cfg.color||"")?parseInt(cfg.color.slice(1),16):0x5865F2;
   const embed=new EmbedBuilder().setColor(color).setDescription(content.slice(0,4096));
   const title=applyWelcomeVariables(cfg.title||"",vars),image=safeImageUrl(applyWelcomeVariables(cfg.image||"",vars)),thumb=safeImageUrl(applyWelcomeVariables(cfg.thumbnail||"",vars)),footer=applyWelcomeVariables(cfg.footer||"",vars);
   if(title)embed.setTitle(title.slice(0,256));if(cfg.dynamicImageEnabled)embed.setImage("attachment://welcome-card.png");else if(image)embed.setImage(image);if(thumb)embed.setThumbnail(thumb);if(footer)embed.setFooter({text:footer.slice(0,2048)});if(cfg.timestamp!==false)embed.setTimestamp();
   await member.send({embeds:[embed],files,allowedMentions:{parse:[]}});
  }else await member.send({content,files,allowedMentions:{parse:[]}});
  res.json({ok:true});
 }catch(error){console.error("DM welcome test failed:",error);res.status(502).json({error:/cannot send messages to this user|dm is disabled|50007/i.test(error.message||"")?"Discord could not deliver the DM. Check that your account allows server-member DMs.":error.message||"Could not send test DM."});}
});
app.post("/internal/guilds/:guildId/test-welcome", requireSyncSecret, async (req, res) => {
  const guild = client.guilds.cache.get(req.params.guildId);
  if (!guild) return res.status(404).json({ error: "Bot is not in this server." });
  try {
    const settings = req.body && req.body.settings || {};
    if (!settings.welcomeChannelId) return res.status(400).json({ error: "Choose a welcome channel first." });
    const channel = guild.channels.cache.get(String(settings.welcomeChannelId)) || await guild.channels.fetch(String(settings.welcomeChannelId)).catch(() => null);
    if (!channel || !channel.isTextBased()) return res.status(400).json({ error: "Selected channel is unavailable or is not a text channel." });
    const me = guild.members.me || await guild.members.fetchMe();
    const perms = channel.permissionsFor(me);
    if (!perms) return res.status(403).json({ error: "Bot cannot view this channel. Give it View Channel permission." });
    const required = ["ViewChannel", "SendMessages"];
    if (settings.welcomeEmbed) required.push("EmbedLinks");
    if (settings.welcomeEmbedConfig?.dynamicImageEnabled) required.push("AttachFiles");
    const missing = required.filter(permission => !perms.has(permission));
    if (missing.length) return res.status(403).json({ error: "Missing channel permissions: " + missing.join(", ") + ". Allow these permissions for Vishnu Rajbot in the selected channel." });
    await sendWelcome(channel, guild, settings, req.body.userId, true);
    res.json({ ok: true });
  } catch (error) {
    console.error("Test welcome error:", error);
    const detail = error?.rawError?.message || error?.message || "Unknown Discord API error";
    res.status(500).json({ error: "Test message failed: " + detail });
  }
});


app.post("/internal/guilds/:guildId/test-goodbye",requireSyncSecret,async(req,res)=>{
 const guild=client.guilds.cache.get(String(req.params.guildId));
 if(!guild)return res.status(404).json({error:"Bot is not in this server."});
 try{
  const settings=req.body?.settings||{};
  if(!settings.goodbyeChannelId)return res.status(400).json({error:"Choose a Goodbye channel first."});
  const channel=guild.channels.cache.get(String(settings.goodbyeChannelId))||await guild.channels.fetch(String(settings.goodbyeChannelId)).catch(()=>null);
  if(!channel||!channel.isTextBased())return res.status(400).json({error:"Selected Goodbye channel is unavailable."});
  const me=guild.members.me||await guild.members.fetchMe(),perms=channel.permissionsFor(me);
  const cfg=settings.goodbyeImageConfig||{},dynamicEnabled=!!cfg.dynamicImageEnabled;
  const outputMode=cfg.outputMode||cfg.dynamicImageDesign?.outputMode||"automatic";
  const useEmbed=outputMode==="embed"||(outputMode!=="attachment"&&settings.goodbyeEmbed!==false);
  const required=["ViewChannel","SendMessages"];
  if(useEmbed)required.push("EmbedLinks");
  if(dynamicEnabled)required.push("AttachFiles");
  const missing=required.filter(permission=>!perms?.has(permission));
  if(missing.length)return res.status(403).json({error:"Bot needs these Goodbye channel permissions: "+missing.join(", ")+"."});
  const member=guild.members.cache.find(m=>!m.user.bot)||await guild.members.fetch(guild.ownerId);
  const vars=welcomeVariableValues(guild,member,channel,member.id);
  const content=applyWelcomeVariables(settings.goodbyeMessage||"Goodbye ${username}.",vars);
  const welcomeCfg=settings.welcomeEmbedConfig||{},files=[];
  const image=safeImageUrl(applyWelcomeVariables(cfg.image||"",vars));
  const thumbnail=safeImageUrl(applyWelcomeVariables(cfg.thumbnail||"",vars));
  const footer=applyWelcomeVariables(cfg.footer||guild.name,vars);
  const footerIcon=safeImageUrl(applyWelcomeVariables(cfg.footerIcon||"",vars));
  if(dynamicEnabled){
   const dynamicConfig={...welcomeCfg,...cfg,dynamicImageDesign:cfg.dynamicImageDesign||welcomeCfg.dynamicImageDesign||{},dynamicImageBackground:image||cfg.dynamicImageBackground||cfg.image||"",headingText:cfg.dynamicImageDesign?.headingText||"GOODBYE FROM THE SERVER"};
   files.push(await createDynamicWelcomeImage(member,vars,dynamicConfig));
  }
  if(useEmbed){
   const color=/^#[0-9a-fA-F]{6}$/.test(cfg.color||"")?parseInt(cfg.color.slice(1),16):0x5865F2;
   const embed=new EmbedBuilder().setColor(color).setTitle("Goodbye!").setDescription(content.slice(0,4096));
   if(dynamicEnabled)embed.setImage("attachment://welcome-card.png");else if(image)embed.setImage(image);
   if(thumbnail)embed.setThumbnail(thumbnail);
   if(footer)embed.setFooter({text:footer.slice(0,2048),...(footerIcon?{iconURL:footerIcon}:{})});
   if(cfg.timestamp!==false)embed.setTimestamp();
   await channel.send({embeds:[embed],files,allowedMentions:{parse:[]}});
  }else await channel.send({content:content.slice(0,2000),files,allowedMentions:{parse:[]}});
  res.json({ok:true});
 }catch(error){console.error("Goodbye test failed:",error);res.status(502).json({error:error.message||"Could not send Goodbye test."});}
});

app.get("/internal/guilds/:guildId/leaderboard/data",requireSyncSecret,async(req,res)=>{
 const guild=client.guilds.cache.get(String(req.params.guildId));if(!guild)return res.status(404).json({error:"Bot is not in this server."});
 try{
  const category=["chat","voice"].includes(String(req.query.category||"").toLowerCase())?String(req.query.category).toLowerCase():"overall";
  const members=settingsCache[guild.id]?.levelingMembers||{};
  const rows=[];
  for(const [id,raw] of Object.entries(members)){
   const member=guild.members.cache.get(id)||await guild.members.fetch(id).catch(()=>null);if(!member||member.user.bot)continue;
   const data=ensureLevelProgress({...raw});
   rows.push({id,username:member.user.username,displayName:member.displayName||member.user.username,avatar:member.displayAvatarURL({extension:"png",size:128}),level:data.level,xp:data.xp,totalXp:data.totalXp,chatXp:data.chatXp,voiceXp:data.voiceXp,rankValue:category==="chat"?data.chatXp:category==="voice"?data.voiceXp:data.totalXp});
  }
  rows.sort((a,b)=>b.rankValue-a.rankValue||b.totalXp-a.totalXp||a.username.localeCompare(b.username));
  res.set("Cache-Control","no-store");res.json({guildId:guild.id,category,trackedFrom:"tracking-start",members:rows.slice(0,100)});
 }catch(error){console.error("Leaderboard data failed:",error);res.status(500).json({error:"Could not load leaderboard data."});}
});
app.post("/internal/guilds/:guildId/leaderboard",requireSyncSecret,async(req,res)=>{const guild=client.guilds.cache.get(String(req.params.guildId));if(!guild)return res.status(404).json({error:"Bot is not in this server."});try{const settings=getSettings(guild.id);const cfg=settings.leaderboard||{};const channelId=String(req.body?.channelId||cfg.channelId||"");if(!channelId)return res.status(400).json({error:"Choose a leaderboard channel first."});await sendServerLeaderboard(guild,settings,channelId);res.json({ok:true});}catch(error){res.status(502).json({error:error.message||"Could not send leaderboard."});}});
app.post("/internal/guilds/:guildId/test-level-card",requireSyncSecret,async(req,res)=>{
 const guild=client.guilds.cache.get(req.params.guildId);if(!guild)return res.status(404).json({error:"Bot is not in this server."});
 try{const cfg=req.body?.leveling||{};if(!cfg.channelId)return res.status(400).json({error:"Choose a Level Up announcement channel first."});const channel=guild.channels.cache.get(String(cfg.channelId))||await guild.channels.fetch(String(cfg.channelId)).catch(()=>null);if(!channel||!channel.isTextBased())return res.status(400).json({error:"Selected Level Up channel is unavailable."});const me=guild.members.me||await guild.members.fetchMe(),perms=channel.permissionsFor(me);if(!perms?.has("ViewChannel")||!perms?.has("SendMessages")||!perms?.has("AttachFiles"))return res.status(403).json({error:"Bot needs View Channel, Send Messages and Attach Files permissions in the Level Up channel."});const userId=String(req.body?.userId||"");if(!/^\d{17,20}$/.test(userId))return res.status(400).json({error:"Could not identify the signed-in Discord account. Please log in again."});const member=guild.members.cache.get(userId)||await guild.members.fetch(userId).catch(()=>null);if(!member)return res.status(400).json({error:"Your signed-in Discord account must be a member of this server to preview its Level Up card."});const settings=getSettings(guild.id),stored=ensureLevelProgress({...((settings.levelingMembers||{})[userId]||{level:0,xp:0,totalXp:0,chatXp:0,voiceXp:0})}),previewData={...stored,rank:getLevelRank(settings,userId)};const file=await makeRankCard(member,previewData,cfg,true);await channel.send({content:"🧪 **Rank Card Preview**",files:[file],allowedMentions:{parse:[]}});res.json({ok:true});}catch(error){console.error("Level card test failed:",error);res.status(500).json({error:error.message||"Could not send rank-card test."});}
});
app.post("/internal/guilds/:guildId/test-youtube",requireSyncSecret,async(req,res)=>{const guild=client.guilds.cache.get(req.params.guildId);if(!guild)return res.status(404).json({error:"Bot is not in this server."});try{const s=req.body?.settings||{};if(!s.youtubeDestinationId)return res.status(400).json({error:"Choose a YouTube notification channel first."});const ch=guild.channels.cache.get(String(s.youtubeDestinationId))||await guild.channels.fetch(String(s.youtubeDestinationId)).catch(()=>null);if(!ch||!ch.isTextBased())return res.status(400).json({error:"Selected YouTube channel is unavailable."});const me=guild.members.me||await guild.members.fetchMe();const p=ch.permissionsFor(me);if(!p?.has(["ViewChannel","SendMessages","EmbedLinks"]))return res.status(403).json({error:"Bot needs View Channel, Send Messages and Embed Links permissions so Discord can show the native YouTube preview."});const source=String(s.youtubeChannelUrl||"YouTube Channel").split("/").filter(Boolean).pop()||"YouTube Channel";const title="Sample YouTube video preview",url="https://www.youtube.com/watch?v=M7lc1UVf-VE";let content=String(s.youtubeMessage||"📢 **{channel}** uploaded a new video!\\n**{video.title}**\\n{video.url}");content=content.replaceAll("{channel}",source).replaceAll("{video.title}",title).replaceAll("{video.url}",url);if(!content.includes(url))content+="\\n"+url;await ch.send({content:content.slice(0,1900),allowedMentions:{parse:[]}});res.json({ok:true});}catch(e){res.status(500).json({error:"YouTube preview failed: "+e.message});}});
app.post("/internal/guilds/:guildId/test-kick",requireSyncSecret,async(req,res)=>{const guild=client.guilds.cache.get(req.params.guildId);if(!guild)return res.status(404).json({error:"Bot is not in this server."});try{const s=req.body?.settings||{};if(!s.kickDestinationId)return res.status(400).json({error:"Choose a Kick notification channel first."});const ch=guild.channels.cache.get(String(s.kickDestinationId))||await guild.channels.fetch(String(s.kickDestinationId)).catch(()=>null);if(!ch||!ch.isTextBased())return res.status(400).json({error:"Selected Kick channel is unavailable."});const me=guild.members.me||await guild.members.fetchMe();const p=ch.permissionsFor(me);if(!p?.has(["ViewChannel","SendMessages","EmbedLinks"]))return res.status(403).json({error:"Bot needs View Channel, Send Messages and Embed Links permissions."});const raw=String(s.kickChannelUrl||"username").trim();const slug=raw.split("/").filter(Boolean).pop().replace(/^@/,"")||"username";const link="https://kick.com/"+slug;const thumbnail="";const title="Sample Kick live preview";const streamer=slug;const category="Live";const viewers=1250;const started="Just now";const vars={channel:slug,title,url:link,viewers:String(viewers),category,streamer,thumbnail,startedat:started};let content=String(s.kickMessage||"🔴 **{channel}** is live on Kick!\\n**{title}**\\n{category} · {viewers} viewers\\n{url}");for(const [key,value] of Object.entries(vars))content=content.replaceAll("{"+key+"}",String(value));const embed=new EmbedBuilder().setColor(0x53FC18).setTitle(title).setURL(link).setDescription("**"+streamer+"** is live on Kick.\\n**Category:** "+category+"\\n**Viewers:** "+viewers+"\\n**Started:** "+started);if(safeImageUrl(thumbnail))embed.setImage(safeImageUrl(thumbnail));embed.setTimestamp();const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel("Watch Live").setStyle(ButtonStyle.Link).setURL(link));await ch.send({content:content.slice(0,1900),embeds:[embed],components:[row],allowedMentions:{parse:[]}});res.json({ok:true});}catch(e){res.status(500).json({error:"Kick preview failed: "+e.message});}});

app.listen(port, "0.0.0.0", () => console.log(`Bot API running on port ${port}`));
console.log("Runtime:", process.version, "Platform:", process.platform, "Architecture:", process.arch);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let discordStartupState = "waiting";
let discordRetryAfter = null;

async function startDiscordGateway() {
  let attempt = 0;
  while (!client.isReady()) {
    attempt += 1;
    discordStartupState = "connecting_gateway";
    console.log("Starting Discord Gateway login attempt:", attempt);
    const loginWatchdog = setTimeout(() => {
      if (!client.isReady()) console.error("Discord Gateway login is still pending. WebSocket status:", client.ws.status);
    }, 30000);

    try {
      // discord.js performs the required Gateway REST discovery itself.
      // Avoid a separate /gateway/bot preflight request before client.login().
      await client.login(token);
      clearTimeout(loginWatchdog);
      discordStartupState = client.isReady() ? "ready" : "gateway_login_pending";
      console.log("Discord login handshake completed.");
      return;
    } catch (error) {
      clearTimeout(loginWatchdog);
      discordStartupState = "gateway_login_error";
      const rawRetry = Number(error?.rawError?.retry_after);
      const retryAfterMs = Number.isFinite(rawRetry) && rawRetry > 0
        ? rawRetry * 1000
        : (Number.isFinite(Number(error?.retryAfter)) && Number(error.retryAfter) > 0
          ? Number(error.retryAfter)
          : 60000);
      const status = Number(error?.status || error?.httpStatus || error?.rawError?.status || 0);
      // Invalid credentials/permissions must not be retried in a loop: repeated
      // 401/403 responses can contribute to Discord's invalid-request threshold.
      if (status === 401 || status === 403) {
        discordStartupState = "blocked_invalid_credentials_or_permissions";
        discordRetryAfter = null;
        console.error("Discord Gateway login stopped after a non-retryable HTTP error. Fix the bot credentials/permissions before restarting:", {
          status,
          code: error?.code || null,
          message: String(error?.message || error).slice(0, 240)
        });
        return;
      }
      // Respect Discord's full Retry-After value. Capping it at 30 minutes
      // can cause an early retry while the IP is still temporarily restricted.
      const delayMs = Math.max(5000, retryAfterMs);
      discordRetryAfter = new Date(Date.now() + delayMs).toISOString();
      console.error("Discord Gateway login failed; service will retry after the provider cooldown:", {
        status: status || null,
        code: error?.code || null,
        message: String(error?.message || error).slice(0, 240),
        retryAfterSeconds: Math.ceil(delayMs / 1000)
      });
      await sleep(delayMs + 1500);
    }
  }
}

client.once("ready", () => {
  discordStartupState = "ready";
  discordRetryAfter = null;
  console.log(`Vishnu Rajput Bot online: ${client.user.tag}`);
  for(const guild of client.guilds.cache.values()){
    const me=guild.members.me;
    const canReadAudit=!!me?.permissions?.has("ViewAuditLog");
    console.log("Audit-log permission diagnostic:",{guildId:guild.id,guildName:guild.name,viewAuditLog:canReadAudit});
  }
});

startDiscordGateway().catch(error => {
  discordStartupState = "startup_error";
  console.error("Unexpected Discord startup error:", error);
});

