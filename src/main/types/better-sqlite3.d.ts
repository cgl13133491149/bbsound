/**
 * better-sqlite3 的最小类型声明。
 * 项目里只用到同步 prepare / run / get / all / exec / transaction / pragma / close，
 * 这里只声明这些能力，避免为了类型定义再引入 @types/better-sqlite3。
 *
 * @file better-sqlite3.d.ts
 * @description 为 better-sqlite3 提供最小化的 ambient 模块类型声明，覆盖项目实际使用的同步数据库 API
 * @dependencies 无（TypeScript 声明文件，不产生运行时依赖）
 * @usedBy data/db.ts 在编译期获得 better-sqlite3 类型（由 tsconfig 自动包含）
 * @note 无运行时代码；如需新增数据库 API 需手动在此扩展声明
 */
declare module 'better-sqlite3' {
  interface RunResult {
    changes: number
    lastInsertRowid: number | bigint
  }

  interface Statement {
    run(...params: unknown[]): RunResult
    get(...params: unknown[]): any
    all(...params: unknown[]): any[]
  }

  interface Database {
    prepare(sql: string): Statement
    exec(sql: string): Database
    pragma(name: string, value?: unknown): any
    transaction<T extends (...args: any[]) => any>(fn: T): T
    close(): void
  }

  interface DatabaseOptions {
    readonly?: boolean
    fileMustExist?: boolean
    timeout?: number
    verbose?: (message?: any, ...args: any[]) => void
  }

  const Database: {
    new (filename: string, options?: DatabaseOptions): Database
  }

  export default Database
}
