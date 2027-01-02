#include <emscripten/em_js.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

#define CHARSET_COUNT 4
#define TABLE_SIZE 65536

EM_JS(void, subtile_charset_fill, (int charset, uint16_t *table), {
  const names = ["shift_jis", "gbk", "big5", "euc-kr"];
  const firstLead = charset === 2 ? 0xa1 : 0x81;
  const codes = [];
  const bytes = [];
  for (let code = 1; code < 256; code++) {
    if (code === 10) continue;
    codes.push(code);
    bytes.push(code, 10);
  }
  for (let lead = firstLead; lead < 0xff; lead++) {
    if (charset === 0 && (lead === 0xed || lead === 0xee)) continue;
    for (let trail = 0x40; trail < 0xff; trail++) {
      codes.push((lead << 8) | trail);
      bytes.push(lead, trail, 10);
    }
  }
  const text = new TextDecoder(names[charset]).decode(new Uint8Array(bytes)).split("\n");
  const start = table >>> 1;
  for (let i = 0; i < codes.length; i++) {
    const character = text[i].charCodeAt(0);
    if (text[i].length !== 1 || character === 0xfffd || HEAPU16[start + character]) continue;
    HEAPU16[start + character] = codes[i];
  }
});

static _Atomic(uint16_t *) tables[CHARSET_COUNT];

uint32_t subtile_charset_encode(int charset, uint32_t codepoint) {
  if (codepoint < 0x80 || codepoint >= TABLE_SIZE) return codepoint < 0x80 ? codepoint : 0;
  uint16_t *table = atomic_load_explicit(&tables[charset], memory_order_acquire);
  if (!table) {
    uint16_t *fresh = calloc(TABLE_SIZE, sizeof(*fresh));
    if (!fresh) return 0;
    subtile_charset_fill(charset, fresh);
    if (atomic_compare_exchange_strong(&tables[charset], &table, fresh)) {
      table = fresh;
    } else {
      free(fresh);
    }
  }
  return table[codepoint];
}
