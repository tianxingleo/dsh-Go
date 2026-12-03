# Loaded by the staged IEC root CMake project, after its existing targets.
get_target_property(dsh_iec_sources iec_server SOURCES)
list(REMOVE_ITEM dsh_iec_sources main.cpp tty/tty_server.cpp)
add_library(dsh_iec_job SHARED iec-job.cpp ${dsh_iec_sources}
    exec/exec_session.cpp common/sock_client.c common/rpc.c)
target_compile_definitions(dsh_iec_job PRIVATE _GNU_SOURCE)
target_link_libraries(dsh_iec_job PRIVATE iec_caps dl pthread)
target_link_options(dsh_iec_job PRIVATE "LINKER:-z,defs")
