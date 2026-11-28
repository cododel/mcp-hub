import type { Response } from 'express';

/** A listen response can outlive the HTTP request's authorization check. */
export class ManagedStreams {
  private readonly open = new Map<Response, { server: string; client: string }>();

  track(server: string, client: string, response: Response, expiresAt?: number): void {
    this.open.set(response, { server, client });
    const expiry = expiresAt === undefined ? undefined : setTimeout(
      () => response.end(), Math.max(1, expiresAt * 1000 - Date.now())
    );
    expiry?.unref();
    const release = () => {
      clearTimeout(expiry);
      this.open.delete(response);
      response.off('finish', release);
      response.off('close', release);
    };
    response.once('finish', release);
    response.once('close', release);
  }

  close(server: string | undefined, client?: string): void {
    for (const [response, owner] of this.open) {
      if ((server === undefined || owner.server === server) && (client === undefined || owner.client === client)) response.end();
    }
  }
}
