# StudioVyo
 
[Try the live demo](https://studioyvo.com/) · [Download the source](https://github.com/Danishdude45/StudioVyo/archive/refs/heads/main.zip)

A scene editor and an optional single-owner image, video and voice studio by Jacob Malherbe.

## Try Motion locally
Run `python3 -m http.server 8080 --bind 127.0.0.1` in this folder. Open http://localhost:8080/motion.html in a modern desktop browser. Change a scene, play it and export. Drafts use browser storage. Download project backups before clearing site data. Darkroom needs the Worker. Export formats depend on browser support.

## Host the private studio
Use a Cloudflare account with R2, D1 and Workers AI enabled and a recent Node.js installation. Use new resources, not a shared database or bucket. Run from this folder.

```sh
npx wrangler login
npx wrangler d1 create studio-db
npx wrangler r2 bucket create studio-media
```

Copy the returned D1 ID into wrangler.toml and choose a unique Worker name. Then run

```sh
npx wrangler d1 execute studio-db --remote --file schema.sql
npx wrangler r2 object put studio-media/motion.html --remote --file motion.html --content-type text/html
npx wrangler deploy
npx wrangler secret put ADMIN_KEY
```

Set a long random admin secret. Visit the HTTPS Worker URL to sign into Darkroom, then open /motion for the editor. Add optional secrets with `npx wrangler secret put NAME` using MODEL_API_KEY for Muse, OPENROUTER_KEY for OpenRouter and RUNWAY_KEY for Runway. Never commit credentials. Provider availability and permissions vary. Check account limits before generating. The in-app cost estimates are not a billing guarantee. Video polling runs every two minutes.

Use only trusted media and project files. Generated media URLs under /m/ are public to anyone with the URL so video providers can retrieve frames. Keep the bucket private and avoid confidential content. Use access controls and rate limits for production.

## Showcase
index.html and demo.html are a separate public preview, not served by the private Worker. Serve them at a static site root alongside StudioVyo.zip. For demo.html set a CSP sandbox allowing scripts and downloads only. The preview uses a temporary sample project. The sign-in link expects /motion on the same host. No production media, owner setup, admin diagnostics or provider credentials are included. Darkroom was inspired by Nick Vasilescu’s Parallax.
