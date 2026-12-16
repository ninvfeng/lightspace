# Third-Party Notices

Light Space has **zero runtime npm dependencies**. Some source files are ported from or follow
the structure of the open-source projects listed below. Their license notices are reproduced here.

---

## pi-weixin-bridge

- Upstream: <https://github.com/fyc09/pi-weixin-bridge>
- Used in: `src/weixin-ilink.mjs` (iLink HTTP API, messaging, media encryption, inbound batching,
  typing indicator — ported from TypeScript to plain ESM and adapted to Light Space's per-instance store)

```
MIT License

Copyright (c) 2026 fyc09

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

Upstream additional notice: the iLink protocol and QR login flow reference
[huang-x-h/pi-weixinbot](https://github.com/huang-x-h/pi-weixinbot) (MIT License, © huang-x-h).
Both projects use Tencent's official ClawBot / iLink bot API.

---

## QR Code encoder

- Used in: `src/qrcode.mjs` — an independent implementation of ISO/IEC 18004 (byte mode),
  following the well-known reference structure of Project Nayuki's QR Code generator library
  (<https://www.nayuki.io/page/qr-code-generator-library>, MIT License, © Project Nayuki).
  Output is verified module-for-module against the reference `qrcode.js` implementation.
