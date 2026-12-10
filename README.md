# Vishnu Rajput Bot Service

This service runs the Discord gateway bot and exposes an authenticated internal API for the separate dashboard service.

## Environment

Set `DISCORD_BOT_TOKEN`, `DASHBOARD_SYNC_URL` (the dashboard base URL, without a trailing slash), and `BOT_SYNC_SECRET` (must exactly match the dashboard value). The host supplies `PORT` in production. See `.env.example` for placeholders.

## Discord Developer Portal

Enable the Server Members Intent and Message Content Intent required by the bot. The bot code also requests Guild Voice States for voice XP. Enable all privileged intents requested by the application in the Developer Portal.

## Deploy

Install dependencies with `npm install` and start with `npm start`. Never commit real tokens or secrets. Keep this service separate from the dashboard service.

## Operations

Dashboard settings are synchronized every 15 seconds. YouTube and Kick checks run every five minutes. Test permissions and role hierarchy in a private server before enabling moderation or role automation in a production server.
