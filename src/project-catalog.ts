import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export class CatalogInputError extends Error {}

export interface ProjectGroup { id: string; name: string; repoIds: string[] }

/** Personal navigation metadata. Membership never changes a repository's authority or files. */
export class ProjectCatalog {
  constructor(privateDatabase: DatabaseSync) {
    this.db = privateDatabase;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS project_members (
        project_id TEXT NOT NULL REFERENCES project_groups(id), repo_id TEXT NOT NULL,
        PRIMARY KEY(project_id,repo_id)
      );
      CREATE TABLE IF NOT EXISTS repo_display_names (
        repo_id TEXT PRIMARY KEY, name TEXT NOT NULL
      );
    `);
  }
  private readonly db: DatabaseSync;

  list(): ProjectGroup[] {
    const rows = this.db.prepare(`SELECT p.id,p.name,m.repo_id FROM project_groups p
      LEFT JOIN project_members m ON m.project_id=p.id ORDER BY p.name_key,p.id,m.repo_id`).all();
    const groups = new Map<string, ProjectGroup>();
    for (const row of rows) {
      const id = String(row.id);
      let group = groups.get(id);
      if (!group) { group = {id, name:String(row.name), repoIds:[]}; groups.set(id,group); }
      if (typeof row.repo_id === 'string') group.repoIds.push(row.repo_id);
    }
    return [...groups.values()];
  }

  create(name: string, repoIds: string[], available: ReadonlySet<string>, id = randomUUID() as string) {
    const display = name.normalize('NFC').trim();
    if (!display || display.length > 100 || /[\x00-\x1f]/.test(display)) throw new CatalogInputError('请输入 1 至 100 个字符的项目名称。');
    const members = [...new Set(repoIds)].sort();
    if (members.some(r => !available.has(r))) throw new CatalogInputError('仓库列表已更新，请重新选择。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const key = display.toLocaleLowerCase();
      const same = this.db.prepare('SELECT * FROM project_groups WHERE id=?').get(id);
      if (same && same.name !== display) throw new CatalogInputError('请求标识已用于另一个项目。');
      if (!same) {
        if (this.db.prepare('SELECT id FROM project_groups WHERE name_key=?').get(key)) throw new CatalogInputError('已有同名项目。');
        this.db.prepare('INSERT INTO project_groups VALUES(?,?,?)').run(id,display,key);
        for (const repo of members) this.db.prepare('INSERT INTO project_members VALUES(?,?)').run(id,repo);
      }
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK'); throw error;}
    return this.list().find(p=>p.id===id)!;
  }

  add(projectId: string, repoIds: string[], available: ReadonlySet<string>) {
    const members = [...new Set(repoIds)];
    if (!members.length || members.some(r=>!available.has(r))) throw new CatalogInputError('请选择已识别的仓库。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT id FROM project_groups WHERE id=?').get(projectId)) throw new CatalogInputError('项目不存在。');
      const insert=this.db.prepare('INSERT OR IGNORE INTO project_members VALUES(?,?)');
      for (const repo of members) insert.run(projectId,repo);
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
    return this.list().find(p=>p.id===projectId)!;
  }
  renameRepo(repoId: string, name: string, available: ReadonlySet<string>) {
    const display = name.normalize('NFC').trim();
    if (!display || display.length > 100 || /[\x00-\x1f\x7f]/u.test(display))
      throw new CatalogInputError('请输入 1 至 100 个字符的仓库名称。');
    if (!available.has(repoId)) throw new CatalogInputError('仓库列表已更新，请重新选择。');
    this.db.prepare(`INSERT INTO repo_display_names(repo_id,name) VALUES(?,?)
      ON CONFLICT(repo_id) DO UPDATE SET name=excluded.name`).run(repoId, display);
    return { id: repoId, name: display };
  }

  withRepoNames<T extends { id: string }>(repos: T[]): T[] {
    const names = new Map(this.db.prepare('SELECT repo_id,name FROM repo_display_names').all()
      .map(row => [String(row.repo_id), String(row.name)]));
    return repos.map(repo => names.has(repo.id) ? { ...repo, name: names.get(repo.id) } : repo);
  }

  /** Run in the same transaction as the disappearance of the provisional identity. */
  resolveObserved(previousId: string, registeredId: string) {
    this.db.prepare('INSERT OR IGNORE INTO repo_display_names SELECT ?,name FROM repo_display_names WHERE repo_id=?').run(registeredId,previousId);
    this.db.prepare('DELETE FROM repo_display_names WHERE repo_id=?').run(previousId);
    this.db.prepare('INSERT OR IGNORE INTO project_members SELECT project_id, ? FROM project_members WHERE repo_id=?').run(registeredId,previousId);
    this.db.prepare('DELETE FROM project_members WHERE repo_id=?').run(previousId);
  }
}
