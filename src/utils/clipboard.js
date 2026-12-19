/**
 * 文字复制工具
 * 提供评论文字复制功能
 */

/**
 * 复制文本到剪贴板
 * @param {string} text - 要复制的文本
 * @returns {Promise<boolean>} 是否复制成功
 */
export async function copyToClipboard(text) {
  if (!text || typeof text !== 'string') {
    return false;
  }

  try {
    // 优先使用现代的 Clipboard API
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    } else {
      // 降级到传统的 document.execCommand 方法
      return copyTextFallback(text);
    }
  } catch (error) {
    console.warn('复制到剪贴板失败:', error);
    // 尝试降级方案
    return copyTextFallback(text);
  }
}

/**
 * 降级的文本复制方法
 * @param {string} text - 要复制的文本
 * @returns {boolean} 是否复制成功
 */
function copyTextFallback(text) {
  try {
    // 创建一个临时的 textarea 元素
    const textArea = document.createElement('textarea');
    textArea.value = text;
    
    // 设置样式，使其不可见
    textArea.style.position = 'fixed';
    textArea.style.left = '-999999px';
    textArea.style.top = '-999999px';
    
    // 添加到 DOM
    document.body.appendChild(textArea);
    
    // 选中文本
    textArea.focus();
    textArea.select();
    
    // 执行复制命令
    const successful = document.execCommand('copy');
    
    // 清理 DOM
    document.body.removeChild(textArea);
    
    return successful;
  } catch (error) {
    console.warn('降级复制方法失败:', error);
    return false;
  }
}

/**
 * 复制评论文本（保留原始文字与表情标记）
 * @param {string} text - 评论文本
 * @returns {Promise<boolean>} 是否复制成功
 */
export async function copyCommentText(text) {
  if (!text) return false;
  return copyToClipboard(text);
}