import http from 'node:http';
import {readFile} from 'node:fs/promises';
const map={'/':['index.html','text/html; charset=utf-8'],'/style.css':['style.css','text/css'],'/manifest.webmanifest':['manifest.webmanifest','application/manifest+json'],'/icon.svg':['icon.svg','image/svg+xml'],'/app.js':['app.js','text/javascript'],'/firebase-messaging-sw.js':['firebase-messaging-sw.js','text/javascript'],'/firebase-config.js':['firebase-config.js','text/javascript']};
http.createServer(async(req,res)=>{
  const [file,type]=map[new URL(req.url,'http://localhost').pathname]||[];
  try {
    if(!file) throw new Error();
    res.setHeader('Content-Type',type);
    res.end(await readFile(new URL('./dist/'+file,import.meta.url)));
  } catch {
    res.statusCode=file==='firebase-config.js'?200:404;
    res.end(file==='firebase-config.js'?'self.PARTNER_CONFIG = null;':'Not found');
  }
}).listen(4924,'127.0.0.1',()=>console.log('Preview: http://127.0.0.1:4924'));
