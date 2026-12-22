// Host test of entry/src/main/cpp/llama_chat.h, the on-device model's generation, against a real GGUF. No phone.
//
//   cmake -S tools/llama-chat-test -B /tmp/llama-chat-test-build && cmake --build /tmp/llama-chat-test-build -j
//   /tmp/llama-chat-test-build/llama_chat_test                      # the UTF-8 cases only
//   /tmp/llama-chat-test-build/llama_chat_test MODEL.gguf [PROMPTS.jsonl N]
//   REFINE=A.gguf REPAIR=B.gguf /tmp/.../llama_chat_test MODEL.gguf    # adapters of that model too: what each changes, and back
//
// With a model: a reply arrives in whole characters and adds up to its text, the same prompt again decodes only its
// last token and answers the same (greedy), a prompt that shares a beginning keeps it, a prompt over the context is
// refused, stop ends a reply. PROMPTS.jsonl (qwen-template-render.py's output, one {"prompt"} a line) runs the first N
// rendered requests and prints what each cost and the start of its answer.
#include "llama_chat.h"

#include <cassert>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <sstream>
#include <thread>

static int failures = 0;
#define CHECK(cond, what) do { if (!(cond)) { std::fprintf(stderr, "FAIL: %s\n", what); failures++; } } while (0)

static bool valid_utf8(const std::string& s) {
    size_t i = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        size_t n = c < 0x80 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 0;
        if (n == 0 || i + n > s.size()) { return false; }
        for (size_t k = 1; k < n; k++) { if ((static_cast<unsigned char>(s[i + k]) & 0xC0) != 0x80) { return false; } }
        i += n;
    }
    return true;
}

static void utf8_cases() {
    CHECK(utf8_complete_prefix("") == 0, "empty");
    CHECK(utf8_complete_prefix("abc") == 3, "ascii");
    std::string ya = "\xD1\x8F";  // я
    CHECK(utf8_complete_prefix(ya) == 2, "two-byte whole");
    CHECK(utf8_complete_prefix("a" + ya.substr(0, 1)) == 1, "two-byte cut");
    std::string euro = "\xE2\x82\xAC";
    CHECK(utf8_complete_prefix("x" + euro.substr(0, 2)) == 1, "three-byte cut after two");
    CHECK(utf8_complete_prefix("x" + euro) == 4, "three-byte whole");
    std::string emoji = "\xF0\x9F\x98\x80";
    CHECK(utf8_complete_prefix(emoji.substr(0, 3)) == 0, "four-byte cut");
    CHECK(utf8_complete_prefix(emoji) == 4, "four-byte whole");
}

static std::string chat(const std::string& system, const std::string& user) {
    return "<|im_start|>system\n" + system + "<|im_end|>\n<|im_start|>user\n" + user + "<|im_end|>\n<|im_start|>assistant\n";
}

// The value of "prompt" in one line of qwen-template-render.py's output.
static std::string prompt_of(const std::string& line) {
    size_t at = line.rfind("\"prompt\": \"");
    if (at == std::string::npos) { return ""; }
    std::string out;
    for (size_t i = at + 11; i < line.size(); i++) {
        char c = line[i];
        if (c == '"') { break; }
        if (c != '\\') { out += c; continue; }
        char e = line[++i];
        switch (e) {
            case 'n': out += '\n'; break;
            case 't': out += '\t'; break;
            case 'r': out += '\r'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case 'u': {
                unsigned cp = std::stoul(line.substr(i + 1, 4), nullptr, 16);
                i += 4;
                if (cp >= 0xD800 && cp < 0xDC00 && line.compare(i + 1, 2, "\\u") == 0) {
                    unsigned lo = std::stoul(line.substr(i + 3, 4), nullptr, 16);
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    i += 6;
                }
                if (cp < 0x80) { out += char(cp); }
                else if (cp < 0x800) { out += char(0xC0 | (cp >> 6)); out += char(0x80 | (cp & 0x3F)); }
                else if (cp < 0x10000) { out += char(0xE0 | (cp >> 12)); out += char(0x80 | ((cp >> 6) & 0x3F)); out += char(0x80 | (cp & 0x3F)); }
                else { out += char(0xF0 | (cp >> 18)); out += char(0x80 | ((cp >> 12) & 0x3F)); out += char(0x80 | ((cp >> 6) & 0x3F)); out += char(0x80 | (cp & 0x3F)); }
                break;
            }
            default: out += e;
        }
    }
    return out;
}

int main(int argc, char** argv) {
    utf8_cases();
    if (argc < 2) {
        std::printf(failures ? "llama-chat: %d failures\n" : "llama-chat: UTF-8 cases pass (no model given)\n", failures);
        return failures ? 1 : 0;
    }
    llama_backend_init();
    llama_log_set([](ggml_log_level level, const char* text, void*) { if (level >= GGML_LOG_LEVEL_ERROR) std::fputs(text, stderr); }, nullptr);
    ChatSession s;
    int threads = std::getenv("THREADS") ? std::atoi(std::getenv("THREADS")) : 4;
    CHECK(s.load(argv[1], 16384, threads), "the model loads");
    if (!s.loaded()) { return 1; }
    std::atomic<bool> stop{false};

    ChatParams p;
    p.prompt = chat("Answer in one short sentence.", "Say hello in Russian and in English.");
    p.max_tokens = 64;
    p.temperature = 0;
    std::string streamed;
    bool pieces_whole = true;
    ChatResult a = s.run(p, [&](const std::string& piece) { streamed += piece; pieces_whole = pieces_whole && valid_utf8(piece); }, stop);
    std::printf("answer: %s [%s, %d in, %d out, %.0f ms prefill, %.0f ms decode]\n", a.text.c_str(), a.finish.c_str(),
                a.input_tokens, a.output_tokens, a.prefill_ms, a.decode_ms);
    CHECK(a.finish == "stop" || a.finish == "length", "a reply ends");
    CHECK(!a.text.empty(), "a reply has text");
    CHECK(streamed == a.text, "the pieces add up to the text");
    CHECK(pieces_whole, "every piece is whole UTF-8");
    CHECK(a.cached_tokens == 0, "nothing cached before the first request");

    ChatResult b = s.run(p, [](const std::string&) {}, stop);
    if (!s.recurrent()) {
        CHECK(b.cached_tokens == b.input_tokens - 1, "the same prompt again decodes only its last token");
    }
    CHECK(b.text == a.text, "the same prompt answers the same at temperature 0");

    ChatParams c = p;
    c.prompt = chat("Answer in one short sentence.", "What is two plus two?");
    ChatResult cr = s.run(c, [](const std::string&) {}, stop);
    if (!s.recurrent()) {
        CHECK(cr.cached_tokens > 5 && cr.cached_tokens < cr.input_tokens, "a shared beginning is kept");
    }
    std::printf("shared beginning: %d of %d tokens kept; answer: %s\n", cr.cached_tokens, cr.input_tokens, cr.text.c_str());

    // A long shared beginning (a section's system prompt and program), then two different asks: the second keeps the
    // beginning (a recurrent model up to its last checkpoint inside it) and answers exactly as a fresh context does.
    {
        std::string longer = "You answer questions about this list of records.\n";
        for (int i = 0; i < 300; i++) {
            longer += "record " + std::to_string(i) + ": weight " + std::to_string(i * 37 % 101) + " kg, colour " +
                      (i % 3 == 0 ? "red" : i % 3 == 1 ? "green" : "blue") + "\n";
        }
        ChatParams l1 = p, l2 = p;
        l1.prompt = chat(longer, "What colour is record 7? One word.");
        l2.prompt = chat(longer, "What is the weight of record 12? Just the number.");
        s.run(l1, [](const std::string&) {}, stop);
        ChatResult kept = s.run(l2, [](const std::string&) {}, stop);
        ChatSession fresh;
        fresh.load(argv[1], 16384, threads);
        ChatResult ref = fresh.run(l2, [](const std::string&) {}, stop);
        fresh.unload();
        std::printf("long shared beginning: %d of %d tokens kept (%zu checkpoints, %.1f MB); answer: %s | fresh: %s\n",
                    kept.cached_tokens, kept.input_tokens, s.checkpoint_count(), s.checkpoint_bytes() / 1048576.0,
                    kept.text.c_str(), ref.text.c_str());
        CHECK(kept.cached_tokens >= ChatSession::kBatch, "a long shared beginning is kept");
        if (s.recurrent()) {
            CHECK(kept.cached_tokens % ChatSession::kBatch == 0, "a recurrent model keeps it up to a checkpoint");
        }
        CHECK(kept.text == ref.text, "a kept beginning answers as a fresh context does");
    }

    ChatParams big = p;
    std::string many;
    for (int i = 0; i < 20000; i++) { many += " " + std::to_string(i * 7919 % 100003); }
    big.prompt = chat("S", many);
    ChatResult br = s.run(big, [](const std::string&) {}, stop);
    CHECK(br.finish == "error" && br.error.find("context") != std::string::npos, "a prompt over the context is refused");

    ChatParams longer = p;
    longer.max_tokens = 4000;
    longer.prompt = chat("You write long text.", "Count from 1 to 1000, one number a line.");
    std::thread stopper([&] { std::this_thread::sleep_for(std::chrono::milliseconds(300)); stop.store(true); });
    ChatResult lr = s.run(longer, [](const std::string&) {}, stop);
    stopper.join();
    stop.store(false);
    CHECK(lr.finish == "cancelled", "stop ends a reply");
    ChatResult after = s.run(p, [](const std::string&) {}, stop);
    CHECK(after.text == a.text, "after a stop the next request answers as before");

    if (std::getenv("REFINE") && std::getenv("REPAIR")) {
        ChatSession l;
        CHECK(l.load(argv[1], 16384, threads, {{"refine", std::getenv("REFINE")}, {"repair", std::getenv("REPAIR")}}), "the model loads with its adapters");
        // Long enough an answer that a small change of the weights shows in it.
        ChatParams q = p;
        q.prompt = chat("You describe things.", "Describe a garden in the morning, in a few sentences.");
        ChatParams f = q, m = q, none = q;
        ChatResult alone = s.run(q, [](const std::string&) {}, stop);
        f.adapter = "refine";
        m.adapter = "repair";
        none.adapter = "nothing";
        auto go = [&](const ChatParams& x) { return l.run(x, [](const std::string&) {}, stop); };
        ChatResult base = go(q), refine = go(f), refine2 = go(f), repair = go(m), back = go(q), fresh = go(f), bad = go(none), again = go(q);
        std::printf("adapters: base '%s' | refine '%s' | repair '%s'\n", base.text.c_str(), refine.text.c_str(), repair.text.c_str());
        CHECK(base.text == alone.text, "with no adapter asked for, a model that has some answers as the model alone");
        CHECK(refine.text != base.text && repair.text != base.text && repair.text != refine.text, "each adapter changes the answer");
        CHECK(refine.cached_tokens == 0, "another adapter starts the prompt from its beginning");
        if (!l.recurrent()) { CHECK(refine2.cached_tokens > 0, "the same adapter again keeps the prompt"); }
        CHECK(refine2.text == refine.text, "the same adapter answers the same");
        CHECK(back.text == base.text && back.cached_tokens == 0, "taken off, the model answers as before");
        CHECK(fresh.text == refine.text, "put on again, it answers as it did");
        CHECK(bad.finish == "error" && bad.error.find("nothing") != std::string::npos, "an adapter that was not loaded is refused");
        CHECK(again.text == base.text, "after a refusal the next request answers as before");
        ChatSession broken;
        CHECK(!broken.load(argv[1], 4096, threads, {{"refine", argv[1]}}), "a file that is no adapter is refused");
        CHECK(!broken.loaded(), "and nothing stays loaded");
    }

    if (argc >= 4) {
        std::ifstream in(argv[2]);
        int limit = std::atoi(argv[3]);
        std::string line;
        for (int i = 0; i < limit && std::getline(in, line); i++) {
            ChatParams q;
            q.prompt = prompt_of(line);
            q.max_tokens = 4096;
            q.temperature = std::getenv("TEMP") ? static_cast<float>(std::atof(std::getenv("TEMP"))) : 0.0f;
            ChatResult r = s.run(q, [](const std::string&) {}, stop);
            std::string head = std::getenv("FULL") ? r.text : r.text.substr(0, 300);
            std::printf("--- request %d: %s, %d in (%d kept), %d out, prefill %.0f ms (%.0f tok/s), decode %.0f ms (%.1f tok/s)\n%s\n",
                        i, r.finish.c_str(), r.input_tokens, r.cached_tokens, r.output_tokens, r.prefill_ms,
                        (r.input_tokens - r.cached_tokens) * 1000.0 / (r.prefill_ms + 1e-9), r.decode_ms,
                        r.output_tokens * 1000.0 / (r.decode_ms + 1e-9), head.c_str());
            if (r.finish == "error") { std::printf("error: %s\n", r.error.c_str()); }
        }
    }
    s.unload();
    llama_backend_free();
    std::printf(failures ? "llama-chat: %d failures\n" : "llama-chat: all cases pass\n", failures);
    return failures ? 1 : 0;
}
