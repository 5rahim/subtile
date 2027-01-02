#pragma once

#include <stdarg.h>
#include <stddef.h>

size_t subtile_format(char *buffer, size_t capacity, const char *format, va_list arguments);
