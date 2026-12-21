#!/usr/bin/env node
// 对照 Tauri 2 的 NSIS 打包步骤。打包结束时工具会恢复原程序，安装包内保留 NSIS 类型标记。
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const [built,installed] = process.argv.slice(2);
const expected = readFileSync(built);
const offset = expected.indexOf('__TAURI_BUNDLE_TYPE_VAR_UNK');
assert.notEqual(offset,-1,'编译产物缺少 Tauri 类型标记');
expected.write('__TAURI_BUNDLE_TYPE_VAR_NSS',offset,'ascii');
assert.ok(expected.equals(readFileSync(installed)),'安装程序内容不符，除 NSIS 标记外不能有其他变化');
console.log('安装程序主体与 Tauri NSIS 打包输入逐字节一致');
