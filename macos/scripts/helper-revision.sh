#!/bin/sh
# 计算温控助手源码修订号。助手源码不变时，不同时间、不同版本的构建得到相同修订号；
# 客户端据此判断已安装助手是否仍与包内助手逻辑一致，无需仅因重新编译就要求管理员重新授权。
set -eu
cd "$(dirname "$0")/../.."
cat macos/Sources/Thermal.h macos/Sources/Thermal.m macos/Sources/FanPolicy.h macos/Sources/FanPolicy.m \
  macos/Sources/ThermalService.m macos/Sources/ThermalAuthorization.h macos/Sources/ThermalAuthorization.m |
  LC_ALL=C shasum -a 256 | cut -c1-16
