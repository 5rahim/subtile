#include "subtile_format.h"

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

typedef struct {
  char *buffer;
  size_t capacity;
  size_t length;
} Output;

static void put(Output *out, char value) {
  if (out->length + 1 < out->capacity) out->buffer[out->length] = value;
  out->length++;
}

static void put_padded(Output *out, const char *text, size_t length, size_t width, char fill, bool left) {
  size_t padding = width > length ? width - length : 0;
  if (fill == '0' && length && text[0] == '-') {
    put(out, '-');
    text++;
    length--;
  }
  for (size_t i = 0; !left && i < padding; i++) put(out, fill);
  for (size_t i = 0; i < length; i++) put(out, text[i]);
  for (size_t i = 0; left && i < padding; i++) put(out, ' ');
}

static char *write_digits(char *end, uint64_t value, unsigned base, char alphabet, int minimum) {
  while (value || minimum > 0) {
    unsigned digit = value % base;
    *--end = (char)(digit < 10 ? '0' + digit : alphabet + digit - 10);
    value /= base;
    minimum--;
  }
  return end;
}

static uint64_t next_integer(va_list *args, int longs, bool is_signed) {
  if (longs >= 2) return va_arg(*args, uint64_t);
  if (longs == 1) return is_signed ? (uint64_t)va_arg(*args, long) : va_arg(*args, unsigned long);
  return is_signed ? (uint64_t)va_arg(*args, int) : va_arg(*args, unsigned);
}

static char *write_fixed(char *end, double value, int precision) {
  uint64_t scale = 1;
  for (int i = 0; i < precision; i++) scale *= 10;
  double magnitude = value < 0 ? -value : value;
  if (!(magnitude < 1e9)) {
    const char *text = magnitude != magnitude ? "nan" : "big";
    end -= 3;
    memcpy(end, text, 3);
  } else {
    uint64_t scaled = (uint64_t)(magnitude * (double)scale + 0.5);
    if (precision) {
      end = write_digits(end, scaled % scale, 10, 'a', precision);
      *--end = '.';
    }
    end = write_digits(end, scaled / scale, 10, 'a', 1);
  }
  if (value < 0) *--end = '-';
  return end;
}

size_t subtile_format(char *buffer, size_t capacity, const char *format, va_list arguments) {
  Output out = {buffer, capacity, 0};
  va_list args;
  va_copy(args, arguments);
  while (*format) {
    if (*format != '%') {
      put(&out, *format++);
      continue;
    }
    format++;
    bool left = false;
    char fill = ' ';
    for (;; format++) {
      if (*format == '-') {
        left = true;
      } else if (*format == '0') {
        fill = '0';
      } else {
        break;
      }
    }
    size_t width = 0;
    while (*format >= '0' && *format <= '9') width = width * 10 + (size_t)(*format++ - '0');
    int precision = -1;
    if (*format == '.') {
      format++;
      precision = 0;
      if (*format == '*') {
        precision = va_arg(args, int);
        format++;
      }
      while (*format >= '0' && *format <= '9') precision = precision * 10 + (*format++ - '0');
    }
    int longs = 0;
    for (; *format == 'l' || *format == 'h' || *format == 'z' || *format == 't' || *format == 'j'; format++) {
      longs += *format == 'l' ? 1 : *format == 'j' ? 2 : 0;
    }

    char scratch[48];
    char *end = scratch + sizeof(scratch);
    const char *text = end;
    size_t length = 0;
    const char conversion = *format ? *format++ : '\0';
    switch (conversion) {
      case 'd':
      case 'i': {
        int64_t value = (int64_t)next_integer(&args, longs, true);
        char *start = write_digits(end, value < 0 ? -(uint64_t)value : (uint64_t)value, 10, 'a', 1);
        if (value < 0) *--start = '-';
        text = start;
        length = (size_t)(end - start);
        break;
      }
      case 'u':
      case 'x':
      case 'X':
      case 'p': {
        uint64_t value = conversion == 'p' ? (uintptr_t)va_arg(args, void *) : next_integer(&args, longs, false);
        char *start = write_digits(end, value, conversion == 'u' ? 10 : 16, conversion == 'X' ? 'A' : 'a', 1);
        if (conversion == 'p') {
          *--start = 'x';
          *--start = '0';
        }
        text = start;
        length = (size_t)(end - start);
        break;
      }
      case 'e':
      case 'f':
      case 'g':
        text = write_fixed(end, va_arg(args, double), precision < 0 ? 6 : precision > 9 ? 9 : precision);
        length = (size_t)(end - text);
        break;
      case 'c':
        scratch[0] = (char)va_arg(args, int);
        text = scratch;
        length = 1;
        break;
      case 's':
        text = va_arg(args, const char *);
        if (!text) text = "(null)";
        length = precision < 0 ? strlen(text) : strnlen(text, (size_t)precision);
        fill = ' ';
        break;
      default:
        scratch[0] = conversion ? conversion : '%';
        text = scratch;
        length = 1;
    }
    put_padded(&out, text, length, width, left ? ' ' : fill, left);
  }
  va_end(args);
  if (capacity) buffer[out.length < capacity ? out.length : capacity - 1] = '\0';
  return out.length;
}
