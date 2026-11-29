import { HttpException, Injectable } from '@nestjs/common';
@Injectable()
export class AiLimits {
  private active = new Set<string>();
  private requests = new Map<string, number[]>();
  acquire(accountId: string): () => void {
    const now = Date.now();
    for (const [key, times] of this.requests) {
      const recent = times.filter((time) => now - time < 60_000);
      if (recent.length) this.requests.set(key, recent);
      else this.requests.delete(key);
    }
    const recent = this.requests.get(accountId) ?? [];
    if (
      this.active.has(accountId) ||
      this.active.size >= 4 ||
      recent.length >= 10
    ) {
      throw new HttpException(
        'Trợ lý đang bận hoặc bạn đã đạt giới hạn tin nhắn. Vui lòng thử lại sau.',
        429,
      );
    }
    this.requests.set(accountId, [...recent, now]);
    this.active.add(accountId);
    let released = false;
    return () => {
      if (!released) {
        this.active.delete(accountId);
        released = true;
      }
    };
  }
}
