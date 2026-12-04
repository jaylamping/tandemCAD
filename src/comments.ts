// Review comments. The schema and the pure helpers live in reviewdoc.ts; this file keeps the
// browser stores: LocalStore (localStorage fallback) and HttpWorkspaceStore (talks to server/workspace.ts
// so a phone or remote browser saves directly into the workspace's `.tandemcad/reviews/`).
import { emptyDoc, noteRevision, upgradeDoc, type CommentStore, type ReviewDoc } from './reviewdoc';
export * from './reviewdoc';

export class LocalStore implements CommentStore {
  async load(file: string, sha?: string, size?: number): Promise<ReviewDoc> {
    const raw = localStorage.getItem(`review:${file}`);
    const doc = raw ? upgradeDoc(JSON.parse(raw), file) : emptyDoc(file);
    if (sha) noteRevision(doc, sha, size);
    return doc;
  }
  async save(doc: ReviewDoc) { doc.version += 1; localStorage.setItem(`review:${doc.file}`, JSON.stringify(doc)); }
}

function apiUrl(baseUrl: string, relApi: string): string {
  if (baseUrl) return `${baseUrl.replace(/\/$/, '')}/${relApi.replace(/^\//, '')}`;
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/';
  return new URL(relApi.replace(/^\//, ''), base).toString();
}

export class HttpWorkspaceStore implements CommentStore {
  private baseUrl: string;
  private token: string;

  constructor(token = '', baseUrl = '') {
    this.token = token;
    this.baseUrl = baseUrl;
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h['content-type'] = 'application/json';
    if (this.token) h['authorization'] = `Bearer ${this.token}`;
    return h;
  }

  async load(file: string, sha?: string, size?: number): Promise<ReviewDoc> {
    const url = apiUrl(this.baseUrl, `api/workspace/review?path=${encodeURIComponent(file)}`);
    const res = await fetch(url, { headers: this.headers() });
    if (!res.ok) throw new Error(`Could not load workspace review for ${file} (${res.status})`);
    const body = await res.json();
    const doc = body.doc ? upgradeDoc(body.doc, file) : emptyDoc(file);
    if (sha) noteRevision(doc, sha, size);
    return doc;
  }

  async save(doc: ReviewDoc): Promise<void> {
    const url = apiUrl(this.baseUrl, `api/workspace/review?path=${encodeURIComponent(doc.file)}`);
    const res = await fetch(url, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(doc),
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j?.error) detail = `${j.error} (${res.status})`; } catch { /* ignore */ }
      throw new Error(`Could not save workspace review for ${doc.file}: ${detail}`);
    }
    const body = await res.json();
    if (body.doc) Object.assign(doc, upgradeDoc(body.doc, doc.file));
  }
}
