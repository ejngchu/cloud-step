/**
 * Logger - 统一日志
 *
 * 分级：DEBUG / INFO / WARN / ERROR
 * 可通过 URL 参数 ?log=info 控制级别
 * 输出：console + 调试面板
 */

const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

function getCurrentLevel() {
  try {
    const params = new URLSearchParams(window.location.search);
    const level = (params.get('log') || 'debug').toUpperCase();
    return LEVELS[level] !== undefined ? LEVELS[level] : LEVELS.DEBUG;
  } catch {
    return LEVELS.DEBUG;
  }
}

const CURRENT_LEVEL = getCurrentLevel();

function formatTimestamp() {
  return new Date().toISOString().slice(11, 23);
}

function log(level, tag, ...args) {
  try {
    if (level < CURRENT_LEVEL) return;
    const time = new Date().toISOString();
    const levelName = Object.keys(LEVELS).find(k => LEVELS[k] === level) || '?';
    // 安全序列化：Error 对象 JSON.stringify 会丢失 message/stack，需特殊处理
    const safeArgs = args.map(a => {
      if (a instanceof Error) {
        return `${a.name}: ${a.message}` + (a.stack ? '\n' + a.stack.split('\n').slice(0, 3).join('\n') : '');
      }
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return a;
    });
    const line = `[${time}] [${levelName}] [${tag}] ${safeArgs.join(' ')}`;
    console.log(line);
    // 推送到调试面板（仅浏览器环境）
    if (typeof window !== 'undefined' && Array.isArray(window.__yuntuDebugPanel)) {
      window.__yuntuDebugPanel.push({ time, level: levelName, tag, args: safeArgs });
    }
  } catch (e) {
    // 日志失败不能影响主流程
  }
}

export class Logger {
  static debug(source, message, data) {
    log(LEVELS.DEBUG, source, message, data);
  }
  static info(source, message, data) {
    log(LEVELS.INFO, source, message, data);
  }
  static warn(source, message, data) {
    log(LEVELS.WARN, source, message, data);
  }
  static error(source, message, data) {
    log(LEVELS.ERROR, source, message, data);
  }
}

export default Logger;
