// 开机自启：往「启动」文件夹放一个静默启动器，登录 Windows 后自己起来（不需要管理员）
//   node scripts/install-autostart.mjs             安装
//   node scripts/install-autostart.mjs --with-qq   安装，并且顺带把 QQ + NapCat 也拉起来
//   node scripts/install-autostart.mjs --status    看看装没装
//   node scripts/install-autostart.mjs --remove    卸载
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath; // 仅用于提示；vbs 里按 PATH/便携版自己找 node
const STARTUP = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Microsoft',
  'Windows',
  'Start Menu',
  'Programs',
  'Startup',
);
const HOOK = path.join(STARTUP, 'Talkio.vbs');
const LOCAL_VBS = path.join(ROOT, 'start-silent.vbs');

const arg = process.argv[2];

// selfLocate=true 时用「脚本自己所在的目录」当项目根（给仓库里那份 start-silent.vbs 用，
// 换机器/换目录不用改）；启动文件夹里的钩子必须写死本项目路径，因为它不在项目目录里。
function buildVbs(withQq, selfLocate) {
  const lines = [
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    selfLocate ? 'dir = fso.GetParentFolderName(WScript.ScriptFullName)' : `dir = "${ROOT}"`,
    'sh.CurrentDirectory = dir',
    'nodeExe = "node"',
    'If fso.FileExists("D:\\support\\node\\node.exe") Then nodeExe = "D:\\support\\node\\node.exe"',
  ];
  if (withQq) {
    const napcat = path.join(ROOT, 'napcat', 'launcher-user.bat');
    if (fs.existsSync(napcat)) {
      // 先叫 QQ 起来（NapCat 挂在上面），小号连不上会自己重试，不怕顺序
      lines.push(`sh.Run """${napcat}""", 0, False`);
      lines.push('WScript.Sleep 20000');
    }
  }
  lines.push('sh.Run """" & nodeExe & """ """ & dir & "\\scripts\\supervisor.mjs"" --boot", 0, False');
  return lines.join('\r\n') + '\r\n';
}

if (arg === '--status') {
  if (fs.existsSync(HOOK)) {
    console.log('状态：已装 —— 下次登录 Windows 会自动静默启动。');
    console.log('启动器：' + HOOK);
  } else {
    console.log('状态：没装。跑 `node scripts/install-autostart.mjs` 装上。');
  }
  process.exit(0);
}

if (arg === '--remove') {
  let hit = false;
  for (const f of [HOOK, LOCAL_VBS]) {
    try {
      fs.unlinkSync(f);
      console.log('已删除：' + f);
      hit = true;
    } catch {
      /* 没有就算了 */
    }
  }
  console.log(hit ? '卸载完成，开机不会再自动启动了。' : '本来就没装。');
  process.exit(0);
}

const withQq = arg === '--with-qq';
const vbs = buildVbs(withQq, false);

fs.mkdirSync(STARTUP, { recursive: true });
fs.writeFileSync(HOOK, vbs, 'utf8');
fs.writeFileSync(LOCAL_VBS, buildVbs(false, true), 'utf8');

console.log('装好了。');
console.log('  开机启动器：' + HOOK);
console.log('  本地静默脚本：' + LOCAL_VBS + '（想现在试就双击它）');
console.log(withQq ? '  会在启动时先拉起 QQ/NapCat，再起小号。' : '  只起小号；QQ/NapCat 得你自己开（或者加 --with-qq）。');
console.log('\n下次登录 Windows，小号会自己静默起来，控制台还是 http://127.0.0.1:8789');
