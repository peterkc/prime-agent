- Added a local daemon that runs each root session in its own worker and accepts prompts over a private socket.
  Hosted sessions load global resources and ancestor `AGENTS.md` files. They skip resources from the project: settings, extensions, skills (including ancestor `.agents/skills`), prompts, themes, `SYSTEM.md` and `APPEND_SYSTEM.md`.
