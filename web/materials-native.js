// Android WebMessagePort bridge and shared material formatting helpers.
export let nativeUploadPort;
export const androidVersion = navigator.userAgent.match(/PalmWork\/(\d+)\.(\d+)\.(\d+)/);
export const supportsFolderUpload = Boolean(androidVersion && (+androidVersion[1] > 1 || (+androidVersion[1] === 1 && +androidVersion[2] >= 13)));
export const requiresAndroidUpload = Boolean(androidVersion &&
  (+androidVersion[1] > 1 || (+androidVersion[1] === 1 && (+androidVersion[2] > 7 ||
    (+androidVersion[2] === 7 && +androidVersion[3] >= 2)))));

let nativeSerial = 0;
const nativeResponses = new Map();

window.addEventListener('message', event => {
  if (!/PalmWork\//.test(navigator.userAgent) || event.data !== 'palm-work-native-upload-v1' || !event.ports.length ||
      (event.origin && event.origin !== 'null' && event.origin !== location.origin)) return;
  nativeUploadPort?.close();
  nativeUploadPort = event.ports[0];
  nativeUploadPort.onmessage = reply => {
    try {
      const value = JSON.parse(reply.data);
      nativeResponses.get(value.serial)?.(value);
    } catch {}
  };
  nativeUploadPort.postMessage('ready');
  window.dispatchEvent(new Event('palm-work-native-ready'));
});

export function nativeRequest(command, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!nativeUploadPort) return resolve(null);
    const serial = ++nativeSerial;
    let timeout;
    const complete = callback => value => {
      clearTimeout(timeout);
      nativeResponses.delete(serial);
      callback(value);
    };
    nativeResponses.set(serial, complete(resolve));
    timeout = setTimeout(() => complete(reject)(Error('暂时无法读取 Android 上传状态，请返回后查看进度。')), 3500);
    try { nativeUploadPort.postMessage(JSON.stringify({serial, command, ...payload})); }
    catch (error) { complete(reject)(error); }
  });
}

export const fileURL = (id, preview = '') =>
  'api/materials/files/' + encodeURIComponent(id) + preview;

export const isImage = file => /\.(jpe?g|png|webp|gif)$/i.test(file.name);

export const option = (label, value) => new Option(label, value);

export const fileSizeLabel = file => file.size === 0 ? '0 KB' : file.size < 1_000_000
  ? Math.max(1, Math.round(file.size / 1000)) + ' KB'
  : (file.size / 1_000_000).toFixed(1) + ' MB';

export function capacityLabel(result) {
  if (typeof result.organizationUsagePercent !== 'number') return '飞书组织使用比例待管理员同步。';
  const rate = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 1}).format(result.organizationUsagePercent / 100);
  const when = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', dateStyle: 'short'}).format(new Date(result.organizationCapacityAsOf));
  return '飞书组织容量已使用 ' + rate + '（' + when + ' 更新）。';
}
