// Builds a debug APK: web assets -> Capacitor sync -> Gradle. Output: mobile/release/BillBook-debug.apk
// Gradle 8 / AGP 8 cannot run on Java 25 (Android Studio's newest JBR), so a JDK 17-21 is located automatically.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';

function javaMajor(home) {
  const rel = path.join(home, 'release');
  if (!fs.existsSync(rel)) return 0;
  const m = /JAVA_VERSION="?(\d+)/.exec(fs.readFileSync(rel, 'utf8'));
  return m ? Number(m[1]) : 0;
}

function findJdk() {
  const roots = [path.join(os.homedir(), '.jdks'), 'C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Java', 'C:\\Program Files\\Microsoft', '/usr/lib/jvm'];
  const candidates = [process.env.JAVA_HOME, ...roots.flatMap((r) => (fs.existsSync(r) ? fs.readdirSync(r).map((d) => path.join(r, d)) : [])), 'C:\\Program Files\\Android\\Android Studio\\jbr'];
  return candidates.filter(Boolean).find((h) => { const v = javaMajor(h); return v >= 17 && v <= 21; });
}

const jdk = findJdk();
if (!jdk) {
  console.error('No JDK 17-21 found. Install one (e.g. Temurin 21) or set JAVA_HOME. Android Studio\'s Java 25 is too new for Gradle 8.');
  process.exit(1);
}
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk');
if (!fs.existsSync(sdk)) {
  console.error(`Android SDK not found at ${sdk}. Install Android Studio or set ANDROID_HOME.`);
  process.exit(1);
}
const env = { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, PATH: `${path.join(jdk, 'bin')}${path.delimiter}${process.env.PATH}` };
fs.writeFileSync(path.join(mobile, 'android', 'local.properties'), `sdk.dir=${sdk.replaceAll('\\', '\\\\')}\n`);

function run(cmd, args, cwd) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd, env, stdio: 'inherit', shell: win });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

console.log(`JDK: ${jdk}\nSDK: ${sdk}`);
run('npm', ['run', 'sync'], mobile);
run(win ? 'gradlew.bat' : './gradlew', ['assembleDebug', '--console=plain'], path.join(mobile, 'android'));

const apk = path.join(mobile, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
fs.mkdirSync(path.join(mobile, 'release'), { recursive: true });
fs.copyFileSync(apk, path.join(mobile, 'release', 'BillBook-debug.apk'));
console.log(`\nAPK ready: ${path.join(mobile, 'release', 'BillBook-debug.apk')}`);
