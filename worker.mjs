// تحدي تثبيت الثواني — نسخة Cloudflare Workers
// كل الرومات عايشة جوه Durable Object واحد (GameHub)، والملفات الثابتة بتتقدم من فولدر public
import { DurableObject } from 'cloudflare:workers';
import { openSocket, onMessage, closeSocket, sweepRooms, roomCount } from './game.mjs';

const IDLE_CLOSE_MS = 45000; // المتصفح بيبعت ping كل 15 ثانية؛ اللي يسكت 45 ثانية يعتبر منقطع

export class GameHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.socks = new Set();
    this.sweep = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, rooms: roomCount(), sockets: this.socks.size });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    // غلاف بسيط بنفس الشكل اللي game.mjs مستنيه
    const sock = {
      ctx: null,
      lastSeen: Date.now(),
      get readyState() { return server.readyState; },
      send(text) { try { server.send(text); } catch {} },
      close() { try { server.close(1000, 'bye'); } catch {} },
    };
    openSocket(sock);
    this.socks.add(sock);
    this.startSweep();

    const done = () => {
      if (!this.socks.has(sock)) return;
      this.socks.delete(sock);
      closeSocket(sock);
      if (this.socks.size === 0) this.stopSweep();
    };
    server.addEventListener('message', (e) => {
      sock.lastSeen = Date.now();
      if (typeof e.data === 'string' && e.data.length > 4096) return;
      onMessage(sock, e.data);
    });
    server.addEventListener('close', done);
    server.addEventListener('error', done);

    return new Response(null, { status: 101, webSocket: client });
  }

  // التنظيف الدوري بيشتغل بس طول ما فيه حد متصل، عشان الـ Object ينام لما الروم تفضى
  startSweep() {
    if (this.sweep) return;
    this.sweep = setInterval(() => {
      const now = Date.now();
      for (const s of [...this.socks]) {
        if (now - s.lastSeen > IDLE_CLOSE_MS) {
          s.close();
          this.socks.delete(s);
          closeSocket(s);
        }
      }
      sweepRooms();
      if (this.socks.size === 0) this.stopSweep();
    }, 15000);
  }

  stopSweep() {
    if (this.sweep) { clearInterval(this.sweep); this.sweep = null; }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname === '/health') {
      const stub = env.GAME.get(env.GAME.idFromName('main'));
      return stub.fetch(request);
    }
    // أي مسار مش ملف موجود يرجّع الصفحة الرئيسية (روابط الدخول المباشر بالكود)
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404) return env.ASSETS.fetch(new Request(new URL('/', url), request));
    return res;
  },
};
