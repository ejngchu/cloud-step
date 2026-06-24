/**
 * Logger - 统一日志
 *
 * 分级：DEBUG / INFO / WARN / ERROR
 * 可通过 URL 参数 ?log=info 控制级别
 * 支持输出到 console + 调试面板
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

function log(level, source, message, data) {
  if (level < CURRENT_LEVEL) return;

  const ts = formatTimestamp();
  const levelName = Object.keys(LEVELS).find(k => LEVELS[k] === level);
  const prefix = `[${ts}] [${levelName}] [${source}]`;
  const output = `${prefix} ${message}`;

  if (level === LEVELS.ERROR) {
    console.error(output, data !== undefined ? data : '');
  } else if (level === LEVELS.WARN) {
    console.warn(output, data !== undefined ? data : '');
  } else {
    console.log(output, data !== undefined ? data : '');
  }

  // 输出到调试面板（如果存在）
  if (window.__yuntuDebugPanel) {
    window.__yuntuDebugPanel.push({ ts, level: levelName, source, message, data });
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
