# Placeholder image so the compose "full" profile resolves before Phase 4.
# Replaced by the Next.js standalone build when the console ships.
FROM node:24-slim

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "-e", "const http=require('http');const s=http.createServer((q,r)=>{r.setHeader('content-type','text/plain');r.end('VayuOps console is built in Phase 4. Design rules live in DESIGN.md.\\n')});s.listen(3000,'0.0.0.0');"]
