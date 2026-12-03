# Telegram ChatBot

A Telegram bot that relays private messages to per-user topics in an admin group. Reply in the topic to send a message back.

Copy `.env.example` to `.env`, configure the bot and HTTPS webhook, then run `docker compose up -d`. The image uses the existing app data directory when upgrading.

Users can use `/reset` to verify again. 🇨🇭 means plus, 🇧🇼 means minus, and 🇯🇲 means multiplication. If configured and enabled, the Turnstile button opens a Mini App that closes automatically after successful verification. Administrators can use `/admin` and `/help` for bot settings, conversations, user management and encrypted backups.

See the [Chinese README](README.md) for the full command list.
