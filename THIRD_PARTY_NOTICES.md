# Third-Party Notices

This project includes code and design patterns adapted from the following open-source projects, both licensed under the MIT License.

---

## Yuikij/browsewright

- Repository: https://github.com/Yuikij/browsewright
- License: MIT
- Used for: Multi-account isolated auth profile model & safe storage summaries, browser security/path/URL policies, Streamable HTTP MCP tool catalog & annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint`, untrusted web content notice), and Live View / human Take Over session semantics.

```text
MIT License

Copyright (c) 2026 Yuikij

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## citrolabs/ego-lite

- Repository: https://github.com/citrolabs/ego-lite
- License: MIT
- Used for: Compact semantic snapshot tree compaction (`compactSnapshotContent`, `rewriteSnapshotRefIds`), `RefMap` / `parseRef` (`@ref` / `ref=N`) addressing, and JS code-driven multi-step browser execution (`run_js` / `run_script`) pattern in `browser_use` and Browser MCP.

Note: Only the MIT-licensed integration layer from `citrolabs/ego-lite` (`package/ego-browser`, `plugins`, `skills`, `spec`) is referenced; no proprietary/prebuilt desktop browser binaries are bundled or redistributed.

```text
MIT License

Copyright (c) 2026 CitroLabs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
