<img src="docs/logo.webp" alt="TS6 Orbit" width="160">

# TS6 Orbit
**Beyond Server Management.**

A self-hosted, open-source management and automation platform for TeamSpeak 6. Server administration, music bots, video streaming, visual workflows and community management in one powerful web interface.

Formerly *TS6 Manager Fork*, based on [clusterzx/ts6-manager](https://github.com/clusterzx/ts6-manager). Not affiliated with or endorsed by TeamSpeak Systems GmbH.

![Backend version](https://img.shields.io/github/package-json/v/DomeNinchen/ts6-orbit?filename=packages%2Fbackend%2Fpackage.json&label=backend)
![Frontend version](https://img.shields.io/github/package-json/v/DomeNinchen/ts6-orbit?filename=packages%2Ffrontend%2Fpackage.json&label=frontend)
[![Sidecar version](https://img.shields.io/badge/sidecar-v4.1.0-blue)](packages/sidecar/version.go)
![License](https://img.shields.io/badge/license-GPLv3-green.svg)
![AI assisted](https://img.shields.io/badge/AI%20assisted-project-00ADD8.svg)

It talks to TeamSpeak over the **WebQuery HTTP API**, the ServerQuery replacement in TeamSpeak 6. Telnet is not used.

> An AI-assisted fork of [clusterzx/ts6-manager](https://github.com/clusterzx/ts6-manager). [CHANGELOG.md](CHANGELOG.md) lists every change, newest first, and each finished month is also published under [Releases](https://github.com/DomeNinchen/ts6-orbit/releases).

## Screenshots

<details>
<summary><b>Dashboard, music bots, video streaming, bot flows and permissions</b> (click to expand)</summary>

### Dashboard
Live users, channels, uptime, ping and bandwidth of a virtual server, or all servers side by side, plus the support queue at a glance where one is running, with tiles each user can arrange for their own account.

![Dashboard](docs/dashboard.png)

### Music Bots
Several bots per server, each with its own queue and volume, playing radio, YouTube or your own library. A channel that is live right now (a Twitch or Kick channel, a YouTube live) plays as sound with `!play <link>` or from the web player until it is stopped or the channel goes offline; an admin can switch this off or set a time limit per server connection under Settings -> Streaming.

![Music Bots](docs/musicbots.png)

### Video Streaming
Streams YouTube, Twitch, Kick, a direct URL or a library video into a channel over WebRTC. One video stream can run at a time by default; an admin can allow several at once under Settings -> Streaming, for the whole manager and per server connection (each one needs CPU power and upload bandwidth of its own). YouTube and Twitch videos are limited to 15 minutes by default; an admin can raise that under Settings -> Streaming (up to 240 minutes). A channel that is live right now (Twitch, Kick, YouTube live) streams with picture and sound until it is stopped, skipped or goes offline; if the connection breaks, the stream is reopened by itself, and during a Twitch ad break viewers see a notice instead of a black picture. An admin switches live video on per server connection under Settings -> Streaming (off by default).

![Video Streaming](docs/video-streaming.png)

### Bot Flows
A visual editor for automation: triggers, conditions and actions on a canvas.

![Flow Editor](docs/flow-editor.png)

Ready-made templates, imported with one click:

![Flow Templates](docs/flow-templates.png)

A flow can also be exported as a template file and imported on another manager: channels, groups and music bots become inputs that the import maps onto the new server, secrets stay behind, and the import shows what the flow can do and runs a test before the flow is switched on. A newer version of an imported template is shown as an update with the changes against the old version and against the installed flow, and is imported as a copy next to it. A flow can also be duplicated directly, on the same virtual server or (by an admin) onto another connection or virtual server, with the same mapping and without a file, or saved in the instance's template library (**My templates**) and deployed from there onto any connection, as often as needed.

Every save of a flow keeps a version: the editor compares any two versions and restores an older one.

### Permissions
All five permission layers, with a side-by-side comparison that highlights the differences.

![Permissions](docs/permissions-compare.png)

</details>

## Requirements

**Where the manager runs:** Docker with the Compose plugin. ffmpeg, yt-dlp and everything else are part of the images.

**Memory:** at least 1 GB free for the manager. It uses about 250–350 MB itself, plus about 60 MB for each music bot while it plays (a song or a radio station). A TeamSpeak server on the same machine needs its own share on top.

**On the TeamSpeak server** (it can be a different machine):

- **WebQuery over HTTP is switched on.** It is off by default. `query_protocols` has to include `http`, set in `tsserver.yaml`, as a command-line flag or, for the official Docker image, with `TSSERVER_QUERY_HTTP_ENABLED=1`. On a rented server your host may have to do this.
- **A WebQuery API key.** The server prints a `serveradmin` key on its first start; otherwise create one with `apikeyadd`. Without a key, only the music bots work, and pages that need WebQuery are hidden.
- **The query port is reachable** (`query_http_port`, default `10080`) and the manager's address is on the server's query allowlist. Don't open this port to everyone. See [Getting Started](https://github.com/DomeNinchen/ts6-orbit/wiki/Getting-Started).

**Only for some features:**

- **SSH ServerQuery** for bot flows that react to server events, live events in the Query console, channel files, icons and TeamSpeak client avatars. To download or upload files, Orbit also needs access to the TeamSpeak file-transfer port.
- **UDP `50000-50100` open on the host** for video streaming. Every viewer takes four or five of these ports, so the range is enough for about 20 viewers over all streams. This traffic cannot go through an HTTP reverse proxy. On a home server, also set `ICE_ANNOUNCE_IPS` to the host's LAN IP in `.env`, or the video stays black for viewers on that network.

### Supported environments

| Environment | Status |
| --- | --- |
| Linux with Docker Compose | ✅ Recommended |
| Debian 13 | ✅ Documented installation |
| Unraid | ✅ Documented configuration |
| Coolify | ✅ Documented deployment |
| Windows with Docker Desktop | ⚠️ Not officially tested |
| Native Windows installation | ❌ Not officially supported |

### Network ports

These are the defaults. Use the actual ports configured on your TeamSpeak server. Only allow the connections you need.

| From → To | Port | Purpose |
| --- | --- | --- |
| Browser or reverse proxy → Orbit host | TCP `3000` | Web interface and API via nginx (container port `8080`). Behind a reverse proxy, restrict this port to the proxy. |
| Orbit backend → TeamSpeak | TCP `10080` | HTTP WebQuery for server management. Restrict access to the backend. |
| Orbit backend → TeamSpeak | TCP `10022` | SSH ServerQuery for events and file commands, including client avatars. |
| Orbit backend → TeamSpeak | TCP `30033` | File transfers, including icons and avatars. |
| Music bots → TeamSpeak | UDP `9987` | Voice connection. Each virtual server has its own voice port. |
| Video viewers ↔ Orbit host | UDP `50000–50100` | WebRTC media for video streaming. |

**Internal ports:** nginx reaches the backend on TCP `3001` (also bound to `127.0.0.1` on the host). The backend reaches the sidecar on TCP `9800` over the Docker network. Keep both ports private.

## Quick Start (Docker)

Starting from a fresh server? The wiki's [Install on Debian 13](https://github.com/DomeNinchen/ts6-orbit/wiki/Install-on-Debian-13) walks through every step from the first login, Docker included.

1. Clone the repository. The images are built from source, so the compose file alone is not enough.

   ```bash
   git clone https://github.com/DomeNinchen/ts6-orbit.git
   cd ts6-orbit
   ```

2. Create a `.env` file with two random secrets. `JWT_SECRET` is required. `ENCRYPTION_KEY` encrypts stored TeamSpeak credentials; without it, `JWT_SECRET` is used for that too.

   ```bash
   echo "JWT_SECRET=$(openssl rand -base64 32)" >> .env
   echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .env
   ```

   For a remote server, set `FRONTEND_URL` in `.env` to the address you will use in your browser, including the scheme and any non-default port (for example, `https://orbit.example.com`). Leave off `/setup`.

3. Create the shared Docker network, once per host. The compose file expects it to exist.

   ```bash
   docker network create ts6-network
   ```

4. Build and start the stack. The first build takes a few minutes.

   ```bash
   docker compose up -d --build
   ```
5. Create your admin account at `http://localhost:3000/setup` if your browser runs on the Docker host. From another machine, open `/setup` at the address you configured above, for example `https://orbit.example.com/setup` behind an HTTPS reverse proxy or `http://192.168.1.10:3000/setup` on a trusted LAN. Replace the example address with your own.
5. Open `http://localhost:3000/setup` and create your admin account.
6. Add your TeamSpeak server under **Settings → Connections**: host, WebQuery port and API key (the key can stay empty, see above). **Test** checks WebQuery, SSH query, file transfer, the voice port and the video sidecar one by one and says what to fix; **Test these values** does the same in the form before you save.

**Good to know before you go live:**

- **Behind a reverse proxy, set `TRUST_PROXY`** to the number of proxies in front of the backend: `1` (default) for the frontend container alone, `2` with a host nginx or Coolify in front. **Settings → Network** shows the right value. A wrong value makes rate limits, the Connection Journal, the Change Log and IP bans see the wrong address. See [Deployment](https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment) and, if you ever ban yourself, [Troubleshooting](https://github.com/DomeNinchen/ts6-orbit/wiki/Troubleshooting#an-ip-ban-locked-me-out-or-does-not-catch-the-visitor).
- **The frontend, backend and sidecar run without root.** The frontend's nginx listens on port `8080` inside its container. On startup, `volume-init` runs as root to set ownership of the data and music volumes, then exits. `Exited (0)` is normal for this service. Bind mounts need a one-time `chown -R 1000:1000`. See [Running unprivileged](https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment#running-unprivileged).

- **Local changes to the stack go into `docker-compose.override.yml`**, never into `docker-compose.yml`: Compose loads the override automatically and `git pull` keeps working. `docker-compose.override.example.yml` shows one, giving each container its own LAN IP (macvlan, Unraid `br0`). See [Own LAN IPs per container](https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment#own-lan-ips-per-container).

[Configuration](https://github.com/DomeNinchen/ts6-orbit/wiki/Configuration) lists every environment variable.

## Updating

To update TS6 Orbit to the latest version from `main`, run the following command inside your installation directory.

```bash
git pull --autostash && docker compose up -d --build
```

Database migrations are applied automatically during startup.

- Create a backup before updating.
- Keep local deployment changes in `docker-compose.override.yml`.
- Check **Settings → Update Status** to verify your installed versions.

See [Deployment](https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment#updating) for further details.

## Features

**Server management**

- **Dashboard and statistics**: live stats with the online or offline status of the server, an overview of all servers with a small panel each, tiles each user arranges for themselves (including a server monitoring panel that sums up the server in one card, one with the server's music bots and what they play, and one listing who is online from the server groups they pick; the tiles that list things have a height setting, like the channel tree and the lists of the Files, Icons, Permissions and Server Groups pages), up to a month of history (users, bandwidth, ping, and the voice clients' packet loss and ping as TeamSpeak reports them) for one server or all of them on one page, and an online count that can leave out chosen server groups and the music bots. The manager does not offer a Prometheus metrics endpoint; it can be added on request (open an issue). → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Dashboard)
- **Channels and clients**: a drag-and-drop channel tree with client status and server group icons and an info card and right-click menu per client (message, poke, move, server groups, kick, ban), channel descriptions with formatting buttons and a preview of what TeamSpeak shows, settings for several channels at once, bulk actions on online clients that preview what will happen, report each client's own result and, except for kicks, can be taken back for 24 hours, and a searchable, exportable database of every client the server has seen, with each client's TeamSpeak avatar, version and operating system. → [Channels](https://github.com/DomeNinchen/ts6-orbit/wiki/Channels), [Clients](https://github.com/DomeNinchen/ts6-orbit/wiki/Clients), [Client Database](https://github.com/DomeNinchen/ts6-orbit/wiki/Client-Database)
- **Files and icons**: browse, upload and download channel files, and manage the icon pool. → [Files](https://github.com/DomeNinchen/ts6-orbit/wiki/Files), [Icons](https://github.com/DomeNinchen/ts6-orbit/wiki/Icons)
- **Permissions and groups**: all five layers, offline clients included, with bulk apply, compare, a per-client overview and a "Why?" check that says whether one client can kick, ban, move, poke or message another or change their server groups, and which value decides it, also for planned group or value changes before they are saved; server and channel groups with export/import, and server groups given until a deadline (VIP for 30 days) that the manager takes away again when it passes, also after a restart. → [Permissions](https://github.com/DomeNinchen/ts6-orbit/wiki/Permissions), [Groups](https://github.com/DomeNinchen/ts6-orbit/wiki/Server-and-Channel-Groups)
- **Moderation**: a file for every client with their warnings, internal notes and one history of kicks, bans and moves, and cases with an assignee, a closing note and server groups given for a time as a punishment; TeamSpeak complaints arrive as cases, warned clients are told, and rules of your own suggest a kick, group or ban after several warnings; also bans, offline messages, privilege keys and temporary passwords. → [Moderation](https://github.com/DomeNinchen/ts6-orbit/wiki/Moderation), [Tokens and Passwords](https://github.com/DomeNinchen/ts6-orbit/wiki/Tokens-and-Passwords)
- **Rank system**: gives server groups for active time on a virtual server, in tiers you set in hours; idle, muted and away time can be left out, server groups can make time count faster or slower, lower tier groups are taken away on the way up, and an optional rank loss drops inactive clients a tier. The manager reads the client list once per interval rather than asking about every client, and times of existing Auto-Rank flows can be taken over. A ranking shows every client's place, time and progress to the next tier, and an admin can correct a time with a required reason (in the change log; the tier group follows at once). Bonus rules add a daily bonus, a streak bonus, channel factors and a daily bonus limit, and the bot-flow node Give Rank Time gives time from any trigger. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Rank-System)
- **Raid protection**: notices when many clients join a virtual server within a short time (in total, from one network or country, with similar names or with identities the server has never seen), lists them as an incident and pokes or messages your admins; members, protected groups, supporters and bots never count, and a server restart is not mistaken for a raid. It watches first; once an admin switches it to acting it warns, restricts, kicks or briefly bans per rule, with an emergency stop. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Raid-Protection)
- **Support queue**: whoever enters a support channel waits in a fixed order (members of VIP groups first), with position and waiting time shown live, and a server can have several queues with their own supporters (for example technical and general); a supporter takes the next client by pulling them into their channel or with one click (a room is created for both), and recent cases show how long each waited and who helped; waiting clients are told their position, supporters get a poke, and a statistics card sums up waiting times and cases per supporter and day. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Support-Queue)
- **Virtual servers and the instance**: start, stop, create and delete servers on one connection or on all of them side by side, edit settings, send one message to the servers you choose, read logs, take snapshots and compare one with the live server or with another snapshot, or two servers with each other (server settings, groups, channels, members, permissions), bring single groups and channels (or single permissions and fields) back from one, switch the settings and bot flows that still name their old ids, and move all groups and channels of one server onto another with an assistant that first shows what is missing and what cannot come along, or save a server's groups, channels, permissions and bot flows as a template file (without clients, passwords or ids) to set up new, empty servers with. → [Virtual Servers and Instance](https://github.com/DomeNinchen/ts6-orbit/wiki/Virtual-Servers-and-Instance), [Server Logs](https://github.com/DomeNinchen/ts6-orbit/wiki/Server-Logs), [Server Maintenance](https://github.com/DomeNinchen/ts6-orbit/wiki/Server-Maintenance)
- **Query console**: any ServerQuery command with completion, help and a safety check for dangerous commands. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Query-Console)
- **Connection journal**: who signed in to the web interface or joined TeamSpeak, from where, with one-click IP bans. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Connection-Journal)
- **Backups**: back up the manager's database now or on a schedule, with retention, a test that checks a backup without replacing anything, ZIP download and upload, a guided restore that keeps the state before it, optionally the TeamSpeak servers' snapshots with every backup, copies outside the volume, encrypted with a passphrase if you like, and an automatic backup with that server's snapshot before groups, channels or many client profiles are deleted. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Backups)
- **Change log**: every change made through the interface, with user, target, values sent (secrets masked), result and address, and before/after for channels, groups, permissions, server settings, bans and privilege keys. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Change-Log)

**Automation and media**

- **Music bots**: several bots per server playing radio, YouTube, Spotify links and your own library, controlled in the browser or with chat commands such as `!play`, listeners can vote the current track away with `!voteskip`, an optional fair queue lets requests from several people take turns, everyone can save the playing title or a link as a favorite with `!fav` and play it again with `!playfav`, a blocklist for words, sites, YouTube channels and links and optional limits per person keep requests in check, an optional per-bot switch plays songs, YouTube tracks and radio stations at about the same loudness, and each bot can use an existing TeamSpeak identity (imported from its .ini export) whose security level can be raised in the browser; a bot can be duplicated onto the same or another server with its settings and a new identity, or saved as a template for the whole instance and deployed from there onto any server, and one station library (built-in and own radio stations) serves every server connection, each with its own selection. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Music-Bots)
- **Video streaming**: YouTube, Twitch and Kick videos, live channels (switched on by an admin), direct URLs or library videos into a channel over WebRTC, with a queue and a browser preview. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Music-Bots#video-streaming)
- **Bot flows**: a visual automation editor with triggers from server events, schedules, webhooks, chat commands, the support queue and clients starting or stopping a recording, flow control such as conditions, loops and a per-client rate limit, reusable subflows that several flows call with their own parameters and exits, an approval step that holds a critical action until someone approves it in the web interface, plus ready-made templates (among them a recording guard, a music schedule that switches a music bot between playlists and radio stations by time of day, auto move on connect, group notify, scheduled announcements, sticky channel, bad channel name checks, mute mover, exclusive groups, staff online, a dynamic server name, an auto channel pool, anti-flood for channel hopping and server chat, and cleaners for inactive channels and client entries that start as a dry run), export and import of flows as template files (with the subflows they call), duplicating a flow onto the same or another server, a template library for the whole instance to save flows once and deploy them on any server, secrets per virtual server for API keys and tokens that flows send without them standing in the flow, its exports or its logs, a test mode that shows what a flow would do with a sample event without changing anything (with a test response per HTTP request), and a list of executions with their log, where a running one can be cancelled and a failed one started again by hand. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Bot-Flows)
- **Server widgets**: status banners for websites and forums, as a live page, SVG or PNG, with their own online-count filter, or a complete public server page with the channel tree, channel icons and banners, join links per channel, a choice of visible channels and optional About us, rules and FAQ sections; each can be switched off without deleting it. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Widgets)

**Access and appearance**

- **Templates**: a library for the whole installation that keeps server groups and channel groups with their permissions, channels with their subchannels, settings and permissions, music bots and bot flows, independent of the server they came from. Packages put any of them together, in an order of their own, and can be downloaded as a file for another manager. **Deploy** puts a package or a free choice onto one or several virtual servers, with a preview in which names, order and number can be changed for that deploy only. **Clean up** empties a virtual server, or parts of it, after a list, a typed confirmation and a backup.
- **Self-service portal**: an optional area at `/portal` for ordinary TeamSpeak users, switched on per virtual server. Users sign in with their TeamSpeak identity through a one-time code sent to them in TeamSpeak, without a password, and see only their own profile (nickname, online state, server groups). With **Groups** switched on, they give themselves the server groups you made selectable and take them away again (optionally at most a number of them); every change lands in the change log. With **Rank** switched on, they see their own active time, rank and progress from the [rank system](https://github.com/DomeNinchen/ts6-orbit/wiki/Rank-System), and the top 10 if you allow it. With **Favorites** switched on, they play the titles they saved in chat with `!fav` on a music bot of the server. With **Own channel** switched on, they create one channel of their own below the channel you chose, change its name, topic and password, and delete it again; channels left empty can be deleted after a number of days. With **Tickets** switched on, they write to your team and read the answers; the team answers on the page **Support Tickets**, and the answer also reaches the user in TeamSpeak. With **Report** switched on, they tell your team about somebody, which becomes a case under **Moderation**; with **Own warnings**, they see the warnings your team gave them. Portal functions are switched on per virtual server for everyone or for chosen server groups, and every portal page can link your privacy policy and legal notice. It is kept apart from the admin interface, which a portal sign-in never reaches; the admin interface can stay private behind your reverse proxy while the portal is public. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Self-Service-Portal)
- **Telegram bot**: optional and off by default. A user links their own Telegram account with a one-time code, and the bot then works in a private chat with exactly that user's role and server access: who is online, move, kick and ban (with confirmation), give a server group, message a client or the whole server; it connects outward to Telegram only, so no public address is needed. Admins set it up under Settings → Telegram with a bot made with @BotFather. While it is used, nicknames, channel names and message texts go to Telegram. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Telegram-Bot)

- **Security**: six built-in roles (admin, server admin, moderator, bot operator, music operator, viewer) built from individual permissions, editable and joined by roles of your own, with access per server and virtual server checked by the backend, two-factor sign-in, Single Sign-On via OpenID Connect, and encrypted stored credentials. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Users-and-Roles)
- **Privacy**: by default, the browser loads the web interface and its fonts from your own server. Orbit sets no HTTP cookies and uses local storage for the session and preferences. The backend contacts GitHub for update checks and external services you use, such as YouTube or Telegram. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Privacy-and-Hosting)
- **Appearance**: two layouts (Cockpit and Lounge), eleven themes and ten accent colours, as an installation default that each user can override for their own account (it follows them to every device), and a global search (Ctrl+K) that opens any page, settings tab, client (online or from the client database), channel, group, flow or music bot the role may use. → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Themes-and-Appearance)
- **Language**: English, German, French, Polish, Russian, Simplified Chinese and Brazilian Portuguese; all but English and German are translated by the community on [Crowdin](https://crowdin.com/project/ts6forkmanager), and texts not translated yet show in English. Dates and times follow the chosen language.
- **Administration**: users with their profile pictures and sessions, yt-dlp cookies, debug switches, scheduled restarts, update status, and a page that shows how the manager itself is doing (database, flow engine, streaming sidecar, SSH connections). → [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki/Administration)

## Documentation

The [Wiki](https://github.com/DomeNinchen/ts6-orbit/wiki) has the full documentation. Good places to start:

- [Getting Started](https://github.com/DomeNinchen/ts6-orbit/wiki/Getting-Started): connect your server, and what WebQuery and SSH are each for
- [Tips and Pitfalls](https://github.com/DomeNinchen/ts6-orbit/wiki/Tips-and-Pitfalls): behaviour that looks like a bug but isn't
- [Troubleshooting](https://github.com/DomeNinchen/ts6-orbit/wiki/Troubleshooting): what to check when something doesn't happen
- [Deployment](https://github.com/DomeNinchen/ts6-orbit/wiki/Deployment): reverse proxies, Coolify, updates and backups
- [Development](https://github.com/DomeNinchen/ts6-orbit/wiki/Development): architecture, and running it from source

## Known Issues (Upstream TS6 Server Bug)

- **TS3 clients don't see the music bot's avatar** ([teamspeak/teamspeak6-server#122](https://github.com/teamspeak/teamspeak6-server/issues/122)). TS6 clients see it; TS3 clients get stuck on "Loading Image". The TS6 server causes this, so only a TeamSpeak server update can fix it.

## License

GPLv3, see [LICENSE](LICENSE). The fork notice and the terms that still apply to the code of the original project are in [NOTICE](NOTICE). Third-party software and data, with their licenses, are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); parts of the TeamSpeak client protocol code are ported from TSLib and stay under the OSL-3.0.
