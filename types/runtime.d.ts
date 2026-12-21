declare module 'cloudflare:workers' {
  export class WorkerEntrypoint {
    ctx: any;
    env: any;
    constructor(ctx: any, env: any);
  }
}

declare module 'node:net' {
  export function isIP(input: string): number;
}

interface RequestInit {
  duplex?: 'half';
}
