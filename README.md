# Edit Studio (editbot)

Owner-only photo editor: WhatsApp bot + web console. Claude Code (headless) edits photos in GIMP via the GIMP MCP plugin.

- Server: `github-runner@instagrowapp.com`, code in `~/photo-editor-bot`, public at https://editbot.instagrowapp.com
- Services (systemd): `gimp-mcp` (headless GIMP 3.2 + MCP on 127.0.0.1:9877), `editbot-server` (webhook + console, 127.0.0.1:3907), `editbot-worker` (BullMQ queue `editbot`, Redis db 5)
- Secrets: AWS SSM `/lens/editbot/*` (read/written via the server's `capgen` Roles Anywhere profile). Never commit secrets.
- Editor rules: `src/editor-instructions.md`

Deploy: `rsync -a --exclude node_modules --exclude .env --exclude jobs --exclude data ./ github-runner@instagrowapp.com:photo-editor-bot/` then `sudo systemctl restart editbot-server editbot-worker`.
