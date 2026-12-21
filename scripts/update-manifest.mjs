#!/usr/bin/env node
import {readFileSync, statSync, writeFileSync} from 'node:fs';

const output = new URL('../release/', import.meta.url);
const {version, notes, assets} = JSON.parse(readFileSync(new URL('../version.json', import.meta.url)));
const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url)));
const base = new URL(`../../download/v${version}/`, config.plugins.updater.endpoints[0]);
const publicKey = process.env.CLIPNEST_UPDATER_PUBLIC_KEY?.trim();

/** 读取签名工具生成的封装，提前发现公钥配置错误或给错误版本签名。实际验签由桌面更新器完成。 */
function platform(file) {
  if (!statSync(new URL(file, output)).size) throw new Error(`更新包为空 ${file}`);
  const signature = readFileSync(new URL(`${file}.sig`, output), 'utf8').trim();
  const [, signatureBody, trustedComment] = Buffer.from(signature, 'base64').toString('utf8').split(/\r?\n/);
  const signed = Buffer.from(signatureBody || '', 'base64');
  if (signed.length !== 74 || !signed.subarray(2, 10).equals(key.subarray(2, 10))) {
    throw new Error(`${file} 的签名与发布公钥不匹配`);
  }
  const fields = trustedComment?.split('\t').slice(1) || [];
  if (!fields.includes(`file:${file}`) || !fields.includes(`version:${version}`)) {
    throw new Error(`${file} 的签名没有绑定当前文件和版本`);
  }
  return {signature, url: new URL(file, base).href};
}

const [, publicKeyBody] = Buffer.from(publicKey || '', 'base64').toString('utf8').split(/\r?\n/);
const key = Buffer.from(publicKeyBody || '', 'base64');
if (key.length !== 42) throw new Error('CLIPNEST_UPDATER_PUBLIC_KEY 必须是 Tauri signer 生成的公钥');

const macos = platform(`ClipNest-${version}-macos.app.tar.gz`);
const windows = platform(assets.windows);
const manifest = {
  version,
  notes: notes.join('\n'),
  platforms: {'darwin-aarch64': macos, 'darwin-x86_64': macos, 'windows-x86_64': windows}
};
writeFileSync(new URL('latest.json', output), JSON.stringify(manifest, null, 2) + '\n');
