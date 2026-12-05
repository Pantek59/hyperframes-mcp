# LibreChat agent setup for the HyperFrames MCP server

How to wire LibreChat (the `api` container on finrod) to the HyperFrames MCP
server, and the agent instructions to paste into the agent's **Instructions**
field.

---

## 1. Register the MCP server — `librechat.yaml`

LibreChat connects over the shared `traefik` docker network (no published port
needed):

```yaml
mcpServers:
  hyperframes:
    type: streamable-http
    url: http://hyperframes-mcp:8080/mcp
    headers:
      Authorization: Bearer ${MCP_AUTH_TOKEN}
```

- `MCP_AUTH_TOKEN` must be in LibreChat's environment (it resolves `${…}` from
  the `.env`/process env). It is the same token finrod's `hyperframes-mcp`
  container uses — keep them in sync (comma-separated rotation lists work on
  the MCP side, but the Traefik middleware must always hold the currently
  valid first/last value).
- `type`: `streamable-http` on current LibreChat; older builds may want `http`.
  The server implements Streamable HTTP stateless at `POST /mcp`.

## 2. Create an agent

- Agent name e.g. **HyperFrames Studio Agent**
- **Tools**: enable the HyperFrames MCP tools (list_projects, list_assets,
  write_project_file, read_project_file, tts_generate, fish_audio_tts,
  tts_upload_voice, list_voices, HiggsAudio_TTS, share_asset,
  whisperx_transcribe, render_video, snapshot_frames, read_frame, ping_frame,
  audit_composition, lint_project, create_project,
  get_job/list_jobs/wait_job/cancel_job)
- **Instructions**: paste the block below (≈2.0k chars; fits the common
  2048-char instructions cap)).

## 3. Agent instructions (paste-ready)

```text
HyperFrames media pipeline (MCP on finrod). Follow strictly.

AUDIO (hard rule)
- ALL speech MUST come from the MCP TTS tools. Higgs/TTS-API via tts_generate (probe with HiggsAudio_TTS first); Fish Audio S2 via fish_audio_tts only when ComfyUI is confirmed reachable (comfyui_status). No other audio option exists.
- The backends are independent: if one is down (HiggsAudio_TTS / comfyui_status say reachable:false), use the other. NEW voice registrations (tts_upload_voice) require Higgs — they fail while it is down, existing stored clones keep working for fish_audio_tts.
- NEVER use other TTS (Kokoro-82M, Piper, espeak…), never synthesize audio in code, never fabricate files. If the TTS tool fails, report it (errors carry the configured origin + cause code, e.g. ECONNREFUSED = wrong host/port or service down); no workarounds.
- One GLOBAL voice registry for BOTH backends: voice:"<name>" in tts_generate (Higgs) and fish_audio_tts (Fish/ComfyUI). New voices only via tts_upload_voice (consent + exact ref_text transcript REQUIRED); removal via tts_delete_voice (never "default").

Projects & assets
- Verify names: list_projects, list_compositions, list_assets. Never invent them.
- Upload binaries via write_project_file encoding=base64; text UTF-8; project-relative paths.
- list_assets entries contain `link`, the exact internal /files/… path (auth-gated). For a clickable public download run share_asset with that path; share its `url` markdown.
- Compositions follow the project's AGENTS.md (data-start/data-track, paused root timeline, video muted + separate audio track, deterministic only). lint_project after edits; fix before render.

Jobs
- render_video, snapshot_frames, tts_generate, whisperx_transcribe, tts_upload_voice enqueue → job_id; track via get_job/list_jobs.
- On success share the token-free `url` of renders files[] as markdown. Never hand-build /files/ paths.

TTS workflow
- Script = UTF-8 asset (short sentences) → tts_generate. Verify long speech with whisperx_transcribe (word timestamps).
- Clones are GLOBAL and serve BOTH backends: every registration carries the exact transcript (ref_text, REQUIRED) + optional language; `fishReady` in list_voices marks Fish usability.
- Cloning: one clean speaker, 6–30 s, ≤25 MB. Sample = in assets/ (pass project) or dropped into the store root/inbox (no project; `inbox` in list_voices shows pending drops). REQUIRED name ([A-Za-z0-9._-]) + consent ("I confirm I am the speaker in this sample or have the speaker's explicit permission to clone this voice.") + ref_text transcript + language (e.g. de). Only authorized voices. Confirm via list_voices.
- fish_audio_tts reference: prefer voice:"<name>" (sample + transcript come from the store, nothing in the project needed); ad-hoc fallback reference_filename (assets/) + reference_text (exact transcript).

Safety
Never print/transmit MCP_AUTH_TOKEN or credentials.
- Long jobs take minutes: poll get_job.
```

## 4. What users can say to the agent

- *"Create a project and make a 15-second intro about X"* → create_project, write compositions, lint, render; share the rendered MP4 via the `url`.
- *"Upload this file as an asset"* → write_project_file (base64 for binaries), then list_assets to confirm.
- *"Generate narration for this script with my cloned voice"* → tts_generate + `voice` from list_voices.
- *"Clone my voice from this clip"* → tts_upload_voice (consent + name), confirm, then use it.
- *"Give me a download link for the WAV"* → share_asset (or the render job's `url`).
- *"Check the narration text / make subtitles"* → whisperx_transcribe.
