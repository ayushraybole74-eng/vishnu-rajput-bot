# Local fonts for welcome and goodbye cards

Place licensed `.ttf` or `.otf` font files in this folder. On startup, the bot automatically registers each file with `@napi-rs/canvas` using the filename (without its extension) as the font family name. Use that exact family name in the dashboard font selector.

Examples:
- `Poppins-SemiBold.ttf` registers as `Poppins SemiBold`
- `Orbitron-Bold.otf` registers as `Orbitron Bold`

Only add font files you are allowed to use and redistribute. Google Fonts are not the same as Koya's private font catalogue; this folder starts empty until font files are added.