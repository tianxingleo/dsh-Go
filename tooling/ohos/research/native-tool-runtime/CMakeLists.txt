cmake_minimum_required(VERSION 3.16)
project(dsh_native_probe LANGUAGES C)

if(NOT CMAKE_SYSTEM_NAME STREQUAL "OHOS")
  message(FATAL_ERROR "Use the target device OpenHarmony native SDK")
endif()

add_library(dsh_native_probe SHARED probe.c)
target_compile_features(dsh_native_probe PRIVATE c_std_11)
# The public SDK injects --gcc-toolchain into compile commands even though its
# Clang driver ignores that option for OHOS. Keep the source diagnostics fatal.
target_compile_options(dsh_native_probe PRIVATE -Wall -Wextra -Werror
  -Wno-unused-command-line-argument -fvisibility=hidden)
target_link_libraries(dsh_native_probe PRIVATE libchild_process.so)
target_link_options(dsh_native_probe PRIVATE -Wl,-z,defs)
