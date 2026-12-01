// The dealer agent harness (github.com/arkts-dev/dealer, crates/dealer-ffi) behind NAPI, for
// DealerBridge.ets. A call that waits for a model (a stream, a session's step, a decision) runs on a
// thread of its own here, because dealer blocks it; HTTP and tools are done by ArkTS, on the JS
// thread: dealer's transport hands the request to onSend, answered by dealerHead / dealerChunk /
// dealerFinish, and a tool call to the tool's callback, answered by dealerToolFinish.
//
// Every function here runs on the JS thread and throws an Error whose code is dealer's status
// (dealer.h); a promise rejects with the same kind of Error.

#include <napi/native_api.h>
#include <hilog/log.h>

#include <pthread.h>

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "dealer.h"

#undef LOG_DOMAIN
#undef LOG_TAG
#define LOG_DOMAIN 0x0000
#define LOG_TAG "VERA-DEALER"

namespace {

// --- Text -----------------------------------------------------------------------------------

dealer_str Str(const std::string &text)
{
    return dealer_str{reinterpret_cast<const uint8_t *>(text.data()), text.size()};
}

std::string Copy(dealer_str text)
{
    return text.len == 0 ? std::string() : std::string(reinterpret_cast<const char *>(text.ptr), text.len);
}

std::string Take(dealer_error *error)
{
    std::string message = error != nullptr ? dealer_error_message(error) : "dealer failed";
    dealer_error_free(error);
    return message;
}

// --- JS values ------------------------------------------------------------------------------

template <size_t N> void Args(napi_env env, napi_callback_info info, napi_value (&argv)[N])
{
    size_t argc = N;
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
}

std::string StringOf(napi_env env, napi_value value)
{
    size_t length = 0;
    if (value == nullptr || napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
        return "";
    }
    std::string text(length, '\0');
    napi_get_value_string_utf8(env, value, text.data(), length + 1, &length);
    return text;
}

int64_t IntOf(napi_env env, napi_value value)
{
    int64_t number = 0;
    napi_get_value_int64(env, value, &number);
    return number;
}

bool BoolOf(napi_env env, napi_value value)
{
    bool flag = false;
    napi_get_value_bool(env, value, &flag);
    return flag;
}

napi_value Prop(napi_env env, napi_value object, const char *name)
{
    napi_value value = nullptr;
    napi_get_named_property(env, object, name, &value);
    return value;
}

std::vector<napi_value> ItemsOf(napi_env env, napi_value array)
{
    std::vector<napi_value> items;
    uint32_t length = 0;
    if (array == nullptr || napi_get_array_length(env, array, &length) != napi_ok) {
        return items;
    }
    for (uint32_t i = 0; i < length; i++) {
        napi_value item = nullptr;
        napi_get_element(env, array, i, &item);
        items.push_back(item);
    }
    return items;
}

std::vector<std::string> StringsOf(napi_env env, napi_value array)
{
    std::vector<std::string> strings;
    for (napi_value item : ItemsOf(env, array)) {
        strings.push_back(StringOf(env, item));
    }
    return strings;
}

napi_value String(napi_env env, const std::string &text)
{
    napi_value value = nullptr;
    napi_create_string_utf8(env, text.c_str(), text.size(), &value);
    return value;
}

napi_value Bool(napi_env env, bool flag)
{
    napi_value value = nullptr;
    napi_get_boolean(env, flag, &value);
    return value;
}

napi_value Int(napi_env env, int64_t number)
{
    napi_value value = nullptr;
    napi_create_int64(env, number, &value);
    return value;
}

napi_value Double(napi_env env, double number)
{
    napi_value value = nullptr;
    napi_create_double(env, number, &value);
    return value;
}

napi_value Object(napi_env env, std::initializer_list<std::pair<const char *, napi_value>> fields)
{
    napi_value object = nullptr;
    napi_create_object(env, &object);
    for (const auto &field : fields) {
        napi_set_named_property(env, object, field.first, field.second);
    }
    return object;
}

napi_value Array(napi_env env, const std::vector<napi_value> &items)
{
    napi_value array = nullptr;
    napi_create_array_with_length(env, items.size(), &array);
    for (size_t i = 0; i < items.size(); i++) {
        napi_set_element(env, array, i, items[i]);
    }
    return array;
}

/** A failed call: dealer's status and message. */
struct Failure {
    int32_t status = DEALER_OK;
    std::string message;
};

napi_value ErrorOf(napi_env env, const Failure &failure)
{
    napi_value error = nullptr;
    napi_create_error(env, String(env, std::to_string(failure.status)), String(env, failure.message), &error);
    return error;
}

napi_value Throw(napi_env env, const Failure &failure)
{
    napi_throw(env, ErrorOf(env, failure));
    return nullptr;
}

/** Throws what a dealer call failed with; undefined when it did not. */
napi_value Done(napi_env env, int32_t status, dealer_error *error)
{
    return status == DEALER_OK ? nullptr : Throw(env, Failure{status, Take(error)});
}

// --- The one instance this process runs -------------------------------------------------------

/** A session and the callback its events go to; freed when the map and any step of it let it go. */
struct Session {
    dealer_session *handle = nullptr;
    napi_ref onEvent = nullptr;

    Session() = default;
    Session(const Session &) = delete;
    Session &operator=(const Session &) = delete;
    ~Session();
};

struct Module {
    std::mutex mutex;
    dealer_instance *instance = nullptr;
    /** Everything other threads tell JS goes through it, in order. */
    napi_threadsafe_function js = nullptr;
    napi_ref onSend = nullptr;
    int64_t next = 1;
    std::map<int64_t, dealer_exchange *> exchanges;
    std::map<int64_t, dealer_tool_run *> runs;
    std::map<int64_t, dealer_cancel *> cancels;
    std::map<int64_t, std::shared_ptr<Session>> sessions;
};

Module &TheModule()
{
    // Never freed: the instance and its threads live as long as the process.
    static auto *module = new Module();  // NOLINT(cppcoreguidelines-owning-memory)
    return *module;
}

struct Post {
    std::function<void(napi_env)> run;
};

void CallJs(napi_env env, napi_value /*js*/, void * /*context*/, void *data)
{
    std::unique_ptr<Post> post(static_cast<Post *>(data));
    if (env == nullptr) {
        return;
    }
    napi_handle_scope scope = nullptr;
    napi_open_handle_scope(env, &scope);
    post->run(env);
    napi_close_handle_scope(env, scope);
}

bool PostJs(std::function<void(napi_env)> run)
{
    auto *post = new Post{std::move(run)};  // NOLINT(cppcoreguidelines-owning-memory): owned by CallJs
    if (napi_call_threadsafe_function(TheModule().js, post, napi_tsfn_nonblocking) != napi_ok) {
        delete post;  // NOLINT(cppcoreguidelines-owning-memory)
        return false;
    }
    return true;
}

void CallRef(napi_env env, napi_ref callback, std::vector<napi_value> argv)
{
    napi_value fn = nullptr;
    napi_value undefined = nullptr;
    napi_get_reference_value(env, callback, &fn);
    napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, fn, argv.size(), argv.data(), nullptr);
}

Session::~Session()
{
    dealer_session_free(handle);
    napi_ref callback = onEvent;
    if (callback != nullptr) {
        PostJs([callback](napi_env env) { napi_delete_reference(env, callback); });
    }
}

template <typename T> T Find(std::map<int64_t, T> &map, int64_t id, bool remove = false)
{
    std::lock_guard<std::mutex> lock(TheModule().mutex);
    auto found = map.find(id);
    if (found == map.end()) {
        return T{};
    }
    T value = found->second;
    if (remove) {
        map.erase(found);
    }
    return value;
}

template <typename T> int64_t Keep(std::map<int64_t, T> &map, T value)
{
    std::lock_guard<std::mutex> lock(TheModule().mutex);
    int64_t id = TheModule().next++;
    map[id] = std::move(value);
    return id;
}

/**
 * Runs `body` on a detached thread of its own with a 2 MB stack, as Rust gives its own threads:
 * dealer runs Rust code (JSON, schema checks) on it, and musl's default thread stack is far
 * smaller. False when no thread could be made; `body` has not run then.
 */
bool Spawn(std::function<void()> body)
{
    constexpr size_t kStack = 2 * 1024 * 1024;
    auto *task = new std::function<void()>(std::move(body));  // NOLINT(cppcoreguidelines-owning-memory)
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, kStack);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t thread;
    int failed = pthread_create(&thread, &attr, [](void *data) -> void * {
        std::unique_ptr<std::function<void()>> task(static_cast<std::function<void()> *>(data));
        (*task)();
        return nullptr;
    }, task);
    pthread_attr_destroy(&attr);
    if (failed != 0) {
        delete task;  // NOLINT(cppcoreguidelines-owning-memory)
        return false;
    }
    return true;
}

// --- HTTP -------------------------------------------------------------------------------------

/** The call whose thread this is: dealer's transport runs on the thread of the call it serves. */
thread_local int64_t t_call = 0;

void Send(void * /*user*/, const dealer_http_request *request, dealer_exchange *exchange)
{
    Module &module = TheModule();
    int64_t id = Keep(module.exchanges, exchange);
    int64_t call = t_call;
    std::string method = Copy(request->method);
    std::string url = Copy(request->url);
    std::string body = Copy(request->body);
    std::vector<std::pair<std::string, std::string>> headers;
    for (size_t i = 0; i < request->headers.len; i++) {
        headers.emplace_back(Copy(request->headers.ptr[i].name), Copy(request->headers.ptr[i].value));
    }
    bool posted = PostJs([id, call, method, url, body, headers](napi_env env) {
        napi_value header = Object(env, {});
        for (const auto &one : headers) {
            napi_set_named_property(env, header, one.first.c_str(), String(env, one.second));
        }
        napi_value sent = Object(env, {{"method", String(env, method)}, {"url", String(env, url)},
                                       {"header", header}, {"body", String(env, body)}});
        CallRef(env, TheModule().onSend, {Int(env, id), Int(env, call), sent});
    });
    if (!posted) {
        Find(module.exchanges, id, true);
        dealer_exchange_finish(exchange, DEALER_INVALID_STATE, Str("The app could not take the request"));
    }
}

void Log(void * /*user*/, int32_t level, dealer_str text)
{
    if (level >= DEALER_LOG_WARNING) {
        OH_LOG_WARN(LOG_APP, "%{public}s", Copy(text).c_str());
    }
}

// dealerInit(onSend). Once; again it does nothing. Sessions live in memory, as long as their handle.
napi_value Init(napi_env env, napi_callback_info info)
{
    napi_value argv[1] = {nullptr};
    Args(env, info, argv);
    Module &module = TheModule();
    if (module.instance != nullptr) {
        return nullptr;
    }
    // Made once: a retry after a failure reuses them.
    if (module.js == nullptr) {
        napi_create_reference(env, argv[0], 1, &module.onSend);
        napi_create_threadsafe_function(env, nullptr, nullptr, String(env, "dealer"), 0, 1, nullptr, nullptr, nullptr,
                                        CallJs, &module.js);
    }
    dealer_transport transport{nullptr, Send, nullptr};
    dealer_logger logger{nullptr, Log, nullptr};
    dealer_config config{DEALER_STORE_MEMORY, {nullptr, 0}, &transport, &logger};
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_create(DEALER_ABI_VERSION, &config, &module.instance, &error);
    if (status != DEALER_OK) {
        module.instance = nullptr;
        return Done(env, status, error);
    }
    OH_LOG_INFO(LOG_APP, "instance open, abi %{public}u.%{public}u", dealer_abi_version() >> 16,
                dealer_abi_version() & 0xffff);
    return nullptr;
}

// dealerHead(exchange, status, contentType)
napi_value Head(napi_env env, napi_callback_info info)
{
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    Args(env, info, argv);
    std::string type = StringOf(env, argv[2]);
    std::string name = "content-type";
    dealer_header header{Str(name), Str(type)};
    dealer_error *error = nullptr;
    int32_t status = dealer_exchange_head(Find(TheModule().exchanges, IntOf(env, argv[0])),
                                          static_cast<uint16_t>(IntOf(env, argv[1])), dealer_headers{&header, 1},
                                          &error);
    return Done(env, status, error);
}

// dealerChunk(exchange, ArrayBuffer)
napi_value Chunk(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    void *data = nullptr;
    size_t length = 0;
    if (napi_get_arraybuffer_info(env, argv[1], &data, &length) != napi_ok) {
        return Throw(env, Failure{DEALER_INVALID_ARGUMENT, "The chunk is not an ArrayBuffer"});
    }
    dealer_error *error = nullptr;
    int32_t status = dealer_exchange_chunk(Find(TheModule().exchanges, IntOf(env, argv[0])),
                                           dealer_str{static_cast<const uint8_t *>(data), length}, &error);
    return Done(env, status, error);
}

// dealerFinish(exchange, failure): '' for a whole answer, else why the request failed.
napi_value Finish(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    std::string failure = StringOf(env, argv[1]);
    dealer_exchange_finish(Find(TheModule().exchanges, IntOf(env, argv[0]), true),
                           failure.empty() ? DEALER_OK : DEALER_INVALID_STATE, Str(failure));
    return nullptr;
}

// --- Providers, models and tools --------------------------------------------------------------

// dealerAddProvider({id, baseUrl, chatPath, decisionPath}); '' for a path the provider has not.
napi_value AddProvider(napi_env env, napi_callback_info info)
{
    napi_value argv[1] = {nullptr};
    Args(env, info, argv);
    std::string id = StringOf(env, Prop(env, argv[0], "id"));
    std::string base = StringOf(env, Prop(env, argv[0], "baseUrl"));
    std::string chat = StringOf(env, Prop(env, argv[0], "chatPath"));
    std::string decision = StringOf(env, Prop(env, argv[0], "decisionPath"));
    std::vector<dealer_api> apis;
    if (!chat.empty()) {
        apis.push_back({DEALER_API_CHAT_COMPLETIONS, Str(chat)});
    }
    if (!decision.empty()) {
        apis.push_back({DEALER_API_SYSTEM_ONE, Str(decision)});
    }
    dealer_provider provider{Str(id), Str(base), {apis.data(), apis.size()}};
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_add_provider(TheModule().instance, &provider, &error);
    return Done(env, status, error);
}

// dealerAddModel({provider, id, key, decision}): a chat model, or one that decides.
napi_value AddModel(napi_env env, napi_callback_info info)
{
    napi_value argv[1] = {nullptr};
    Args(env, info, argv);
    std::string provider = StringOf(env, Prop(env, argv[0], "provider"));
    std::string id = StringOf(env, Prop(env, argv[0], "id"));
    std::string key = StringOf(env, Prop(env, argv[0], "key"));
    bool decision = BoolOf(env, Prop(env, argv[0], "decision"));
    dealer_model_definition definition{};
    definition.provider = Str(provider);
    definition.id = Str(id);
    definition.key = Str(key);
    definition.api = decision ? DEALER_API_SYSTEM_ONE : DEALER_API_CHAT_COMPLETIONS;
    // Its only differences on the wire are DeepSeek's own response fields (reasoning_content, the
    // cache counts), which other Chat Completions endpoints use the same way or leave out.
    definition.dialect = decision ? DEALER_DIALECT_NONE : DEALER_DIALECT_DEEPSEEK;
    definition.tool_calls = !decision;
    definition.reasoning = !decision;
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_add_model(TheModule().instance, &definition, &error);
    return Done(env, status, error);
}

void Execute(void *user, dealer_str session, const dealer_call *call, dealer_tool_run *run)
{
    int64_t id = Keep(TheModule().runs, run);
    auto *callback = static_cast<napi_ref *>(user);
    std::string where = Copy(session);
    std::string name = Copy(call->name);
    std::string arguments = Copy(call->arguments);
    bool posted = PostJs([callback, id, where, name, arguments](napi_env env) {
        CallRef(env, *callback, {Int(env, id), String(env, where), String(env, name), String(env, arguments)});
    });
    if (!posted) {
        Find(TheModule().runs, id, true);
        std::string text = "The app could not take the tool call";
        dealer_content content{DEALER_CONTENT_TEXT, Str(text), {nullptr, 0}};
        dealer_tool_run_finish(run, true, dealer_contents{&content, 1}, nullptr);
    }
}

// dealerAddTool({name, description, inputSchema}, onExecute(run, session, name, arguments)). The
// calls of one response run together: Vera's tools only look things up.
napi_value AddTool(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    std::string name = StringOf(env, Prop(env, argv[0], "name"));
    std::string description = StringOf(env, Prop(env, argv[0], "description"));
    std::string schema = StringOf(env, Prop(env, argv[0], "inputSchema"));
    auto *callback = new napi_ref();  // NOLINT(cppcoreguidelines-owning-memory): kept by the instance for good
    napi_create_reference(env, argv[1], 1, callback);
    dealer_tool_definition definition{Str(name), Str(description), Str(schema), true};
    dealer_tool tool{callback, Execute, nullptr};
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_add_tool(TheModule().instance, &definition, &tool, &error);
    if (status != DEALER_OK) {
        napi_delete_reference(env, *callback);
        delete callback;  // NOLINT(cppcoreguidelines-owning-memory)
    }
    return Done(env, status, error);
}

// dealerToolFinish(run, isError, text)
napi_value ToolFinish(napi_env env, napi_callback_info info)
{
    napi_value argv[3] = {nullptr, nullptr, nullptr};
    Args(env, info, argv);
    std::string text = StringOf(env, argv[2]);
    dealer_content content{DEALER_CONTENT_TEXT, Str(text), {nullptr, 0}};
    dealer_error *error = nullptr;
    int32_t status = dealer_tool_run_finish(Find(TheModule().runs, IntOf(env, argv[0]), true), BoolOf(env, argv[1]),
                                            dealer_contents{&content, 1}, &error);
    return Done(env, status, error);
}

// --- Calls that wait for a model ----------------------------------------------------------------

struct Response {
    std::string text;
    std::string reasoning;
    std::string reason;
    dealer_usage usage{-1, -1, -1, -1, -1};
    std::vector<std::vector<std::string>> calls;
};

const char *ReasonName(int32_t reason)
{
    switch (reason) {
        case DEALER_FINISH_STOP: return "stop";
        case DEALER_FINISH_TOOL_CALLS: return "tool_calls";
        case DEALER_FINISH_LENGTH: return "length";
        case DEALER_FINISH_CONTENT_FILTER: return "content_filter";
        default: return "other";
    }
}

Response Take(dealer_response *given)
{
    Response response;
    response.text = Copy(dealer_response_text(given));
    response.reasoning = Copy(dealer_response_reasoning(given));
    response.reason = ReasonName(dealer_response_finish_reason(given));
    dealer_response_usage(given, &response.usage);
    for (size_t i = 0; i < dealer_response_call_count(given); i++) {
        dealer_call call;
        if (dealer_response_call(given, i, &call)) {
            response.calls.push_back({Copy(call.id), Copy(call.name), Copy(call.arguments)});
        }
    }
    dealer_response_free(given);
    return response;
}

napi_value UsageOf(napi_env env, const dealer_usage &usage)
{
    return Object(env, {{"input", Int(env, usage.input)}, {"output", Int(env, usage.output)},
                        {"cacheRead", Int(env, usage.cache_read)}});
}

napi_value ResponseOf(napi_env env, const Response &response, bool complete)
{
    std::vector<napi_value> calls;
    for (const auto &call : response.calls) {
        calls.push_back(Object(env, {{"id", String(env, call[0])}, {"name", String(env, call[1])},
                                     {"arguments", String(env, call[2])}}));
    }
    return Object(env, {{"complete", Bool(env, complete)}, {"text", String(env, response.text)},
                        {"reasoning", String(env, response.reasoning)},
                        {"finishReason", String(env, response.reason)},
                        {"usage", UsageOf(env, response.usage)}, {"calls", Array(env, calls)}});
}

using Make = std::function<napi_value(napi_env)>;

/**
 * A promise for what `work` gives on a thread of its own: it fills `failure`, or returns what makes
 * the value. `call` names the call to dealerCancel and to onSend while it runs; `release` runs on
 * the JS thread once it has ended.
 */
napi_value Waiting(napi_env env, int64_t call, std::function<Make(const dealer_cancel *, Failure &)> work,
                   std::function<void(napi_env)> release = nullptr)
{
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);
    dealer_cancel *cancel = dealer_cancel_new();
    {
        std::lock_guard<std::mutex> lock(TheModule().mutex);
        TheModule().cancels[call] = cancel;
    }
    auto settle = [call, deferred, release](napi_env env, const Failure &failure, const Make &make) {
        {
            std::lock_guard<std::mutex> lock(TheModule().mutex);
            auto found = TheModule().cancels.find(call);
            if (found != TheModule().cancels.end()) {
                dealer_cancel_free(found->second);
                TheModule().cancels.erase(found);
            }
        }
        if (release) {
            release(env);
        }
        if (failure.status == DEALER_OK) {
            napi_resolve_deferred(env, deferred, make(env));
        } else {
            napi_reject_deferred(env, deferred, ErrorOf(env, failure));
        }
    };
    bool spawned = Spawn([call, cancel, work, settle]() {
        t_call = call;
        Failure failure;
        Make make = work(cancel, failure);
        PostJs([settle, failure, make](napi_env env) { settle(env, failure, make); });
    });
    if (!spawned) {
        settle(env, Failure{DEALER_INVALID_STATE, "No thread for the call"}, nullptr);
    }
    return promise;
}

// dealerCancel(call): stops it; its promise rejects.
napi_value Cancel(napi_env env, napi_callback_info info)
{
    napi_value argv[1] = {nullptr};
    Args(env, info, argv);
    std::lock_guard<std::mutex> lock(TheModule().mutex);
    auto found = TheModule().cancels.find(IntOf(env, argv[0]));
    if (found != TheModule().cancels.end()) {
        dealer_cancel_trigger(found->second);
    }
    return nullptr;
}

const char *EventName(int32_t kind)
{
    switch (kind) {
        case DEALER_EVENT_TEXT: return "text";
        case DEALER_EVENT_REASONING: return "reasoning";
        case DEALER_EVENT_TOOL_STARTED: return "tool_started";
        default: return nullptr;
    }
}

/** Passes on what DealerBridge listens to; `user` is the callback's reference. */
void OnEvent(void *user, const dealer_event *event)
{
    const char *kind = EventName(event->kind);
    if (kind == nullptr) {
        return;
    }
    auto callback = static_cast<napi_ref>(user);
    std::string text = event->kind == DEALER_EVENT_TOOL_STARTED ? Copy(event->call.name) : Copy(event->text);
    PostJs([callback, kind, text](napi_env env) {
        CallRef(env, callback, {String(env, kind), String(env, text)});
    });
}

// dealerStream(call, provider, model, {system, messages: [{role, text}], options}, onEvent(kind, text)):
// Promise of the response; a request without tools or a session.
napi_value Stream(napi_env env, napi_callback_info info)
{
    napi_value argv[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};
    Args(env, info, argv);
    std::string provider = StringOf(env, argv[1]);
    std::string id = StringOf(env, argv[2]);
    dealer_model *model = nullptr;
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_model(TheModule().instance, Str(provider), Str(id), &model, &error);
    if (status != DEALER_OK) {
        return Done(env, status, error);
    }
    std::string system = StringOf(env, Prop(env, argv[3], "system"));
    std::string options = StringOf(env, Prop(env, argv[3], "options"));
    std::vector<std::pair<int32_t, std::string>> messages;
    for (napi_value item : ItemsOf(env, Prop(env, argv[3], "messages"))) {
        bool assistant = StringOf(env, Prop(env, item, "role")) == "assistant";
        messages.emplace_back(assistant ? DEALER_ROLE_ASSISTANT : DEALER_ROLE_USER,
                              StringOf(env, Prop(env, item, "text")));
    }
    napi_ref onEvent = nullptr;
    napi_create_reference(env, argv[4], 1, &onEvent);
    return Waiting(env, IntOf(env, argv[0]),
        [model, system, options, messages, onEvent](const dealer_cancel *cancel, Failure &failure) -> Make {
            std::vector<dealer_content> contents;
            std::vector<dealer_message> given;
            contents.reserve(messages.size());
            for (const auto &message : messages) {
                contents.push_back({DEALER_CONTENT_TEXT, Str(message.second), {nullptr, 0}});
                given.push_back({message.first, {&contents.back(), 1}});
            }
            dealer_chat_request request{Str(system), {given.data(), given.size()}, 0, Str(options)};
            dealer_response *response = nullptr;
            dealer_error *error = nullptr;
            failure.status = dealer_model_stream(model, &request, cancel, dealer_observer{onEvent, OnEvent},
                                                 &response, &error);
            dealer_model_free(model);
            if (failure.status != DEALER_OK) {
                failure.message = Take(error);
                return nullptr;
            }
            Response taken = Take(response);
            return [taken](napi_env env) { return ResponseOf(env, taken, true); };
        },
        [onEvent](napi_env env) { napi_delete_reference(env, onEvent); });
}

struct Question {
    int32_t kind = DEALER_QUESTION_CHOICE;
    std::string name;
    std::string instructions;
    std::vector<std::pair<std::string, std::string>> options;
    std::vector<bool> described;
};

struct Answer {
    std::string kind;
    std::string name;
    std::string choice;
    double value = 0;
    double confidence = 0;
    std::vector<std::pair<std::string, double>> probabilities;
};

int32_t QuestionKind(const std::string &type)
{
    if (type == "choice") {
        return DEALER_QUESTION_CHOICE;
    }
    if (type == "noul") {
        return DEALER_QUESTION_NOUL;
    }
    return type == "score" ? DEALER_QUESTION_SCORE : -1;
}

Question QuestionOf(napi_env env, napi_value value)
{
    Question question;
    question.kind = QuestionKind(StringOf(env, Prop(env, value, "type")));
    question.name = StringOf(env, Prop(env, value, "name"));
    question.instructions = StringOf(env, Prop(env, value, "instructions"));
    for (napi_value item : ItemsOf(env, Prop(env, value, "options"))) {
        napi_value description = Prop(env, item, "description");
        napi_valuetype type = napi_undefined;
        napi_typeof(env, description, &type);
        question.options.emplace_back(StringOf(env, Prop(env, item, "name")), StringOf(env, description));
        question.described.push_back(type == napi_string);
    }
    return question;
}

std::vector<Answer> AnswersOf(const dealer_decision *decision)
{
    std::vector<Answer> answers;
    for (size_t i = 0; i < dealer_decision_answer_count(decision); i++) {
        dealer_answer given;
        if (!dealer_decision_answer(decision, i, &given)) {
            continue;
        }
        Answer answer;
        answer.kind = given.kind == DEALER_QUESTION_CHOICE ? "choice"
                      : given.kind == DEALER_QUESTION_NOUL ? "noul" : "score";
        answer.name = Copy(given.name);
        answer.choice = Copy(given.choice);
        answer.value = given.value;
        answer.confidence = given.confidence;
        for (size_t j = 0; j < given.probability_count; j++) {
            dealer_probability probability;
            if (dealer_decision_probability(decision, i, j, &probability)) {
                answer.probabilities.emplace_back(Copy(probability.name), probability.value);
            }
        }
        answers.push_back(answer);
    }
    return answers;
}

// dealerDecide(call, provider, model, state, questions): Promise of {model, usage, answers}.
napi_value Decide(napi_env env, napi_callback_info info)
{
    napi_value argv[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};
    Args(env, info, argv);
    std::string provider = StringOf(env, argv[1]);
    std::string id = StringOf(env, argv[2]);
    dealer_model *model = nullptr;
    dealer_error *error = nullptr;
    int32_t status = dealer_instance_model(TheModule().instance, Str(provider), Str(id), &model, &error);
    if (status != DEALER_OK) {
        return Done(env, status, error);
    }
    std::string state = StringOf(env, argv[3]);
    std::vector<Question> questions;
    for (napi_value item : ItemsOf(env, argv[4])) {
        questions.push_back(QuestionOf(env, item));
    }
    return Waiting(env, IntOf(env, argv[0]),
        [model, state, questions](const dealer_cancel *cancel, Failure &failure) -> Make {
            std::vector<std::vector<dealer_option>> options(questions.size());
            std::vector<dealer_question> given;
            for (size_t i = 0; i < questions.size(); i++) {
                const Question &question = questions[i];
                for (size_t j = 0; j < question.options.size(); j++) {
                    dealer_str none{nullptr, 0};
                    options[i].push_back({Str(question.options[j].first),
                                          question.described[j] ? Str(question.options[j].second) : none});
                }
                given.push_back({question.kind, Str(question.name), Str(question.instructions),
                                 {options[i].data(), options[i].size()}});
            }
            dealer_decision_request request{Str(state), {given.data(), given.size()}};
            dealer_decision *decision = nullptr;
            dealer_error *error = nullptr;
            failure.status = dealer_model_decide(model, &request, cancel, &decision, &error);
            dealer_model_free(model);
            if (failure.status != DEALER_OK) {
                failure.message = Take(error);
                return nullptr;
            }
            std::string answered = Copy(dealer_decision_model(decision));
            dealer_usage usage{-1, -1, -1, -1, -1};
            dealer_decision_usage(decision, &usage);
            std::vector<Answer> answers = AnswersOf(decision);
            dealer_decision_free(decision);
            return [answered, usage, answers](napi_env env) {
                std::vector<napi_value> items;
                for (const Answer &answer : answers) {
                    std::vector<napi_value> probabilities;
                    for (const auto &one : answer.probabilities) {
                        probabilities.push_back(
                            Object(env, {{"name", String(env, one.first)}, {"value", Double(env, one.second)}}));
                    }
                    items.push_back(Object(env, {{"type", String(env, answer.kind)},
                                                 {"name", String(env, answer.name)},
                                                 {"choice", String(env, answer.choice)},
                                                 {"value", Double(env, answer.value)},
                                                 {"confidence", Double(env, answer.confidence)},
                                                 {"probabilities", Array(env, probabilities)}}));
                }
                return Object(env, {{"model", String(env, answered)}, {"usage", UsageOf(env, usage)},
                                    {"answers", Array(env, items)}});
            };
        });
}

// --- Sessions -----------------------------------------------------------------------------------

// dealerSessionCreate(id, provider, model, onEvent(kind, text)): the session's number.
napi_value SessionCreate(napi_env env, napi_callback_info info)
{
    napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr};
    Args(env, info, argv);
    std::string id = StringOf(env, argv[0]);
    std::string provider = StringOf(env, argv[1]);
    std::string model = StringOf(env, argv[2]);
    auto session = std::make_shared<Session>();
    dealer_error *error = nullptr;
    int32_t status = dealer_session_create(TheModule().instance, Str(id), Str(provider), Str(model),
                                           &session->handle, &error);
    if (status != DEALER_OK) {
        session->handle = nullptr;
        return Done(env, status, error);
    }
    napi_create_reference(env, argv[3], 1, &session->onEvent);
    status = dealer_session_subscribe(session->handle, dealer_observer{session->onEvent, OnEvent}, &error);
    if (status != DEALER_OK) {
        return Done(env, status, error);
    }
    return Int(env, Keep(TheModule().sessions, session));
}

// dealerSessionFree(session): it ends with a step still running.
napi_value SessionFree(napi_env env, napi_callback_info info)
{
    napi_value argv[1] = {nullptr};
    Args(env, info, argv);
    Find(TheModule().sessions, IntOf(env, argv[0]), true);
    return nullptr;
}

using SetText = int32_t (*)(const dealer_session *, dealer_str, dealer_error **);
using AddContent = int32_t (*)(const dealer_session *, dealer_contents, dealer_error **);

// A function (session, text) over one that takes text.
template <SetText F> napi_value SessionText(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    auto session = Find(TheModule().sessions, IntOf(env, argv[0]));
    std::string text = StringOf(env, argv[1]);
    dealer_error *error = nullptr;
    int32_t status = F(session ? session->handle : nullptr, Str(text), &error);
    return Done(env, status, error);
}

// A function (session, text) over one that takes message content.
template <AddContent F> napi_value SessionContent(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    auto session = Find(TheModule().sessions, IntOf(env, argv[0]));
    std::string text = StringOf(env, argv[1]);
    dealer_content content{DEALER_CONTENT_TEXT, Str(text), {nullptr, 0}};
    dealer_error *error = nullptr;
    int32_t status = F(session ? session->handle : nullptr, dealer_contents{&content, 1}, &error);
    return Done(env, status, error);
}

// dealerSessionSetTools(session, names)
napi_value SessionSetTools(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    auto session = Find(TheModule().sessions, IntOf(env, argv[0]));
    std::vector<std::string> names = StringsOf(env, argv[1]);
    std::vector<dealer_str> given;
    for (const std::string &name : names) {
        given.push_back(Str(name));
    }
    dealer_error *error = nullptr;
    int32_t status = dealer_session_set_tools(session ? session->handle : nullptr,
                                              dealer_strs{given.data(), given.size()}, &error);
    return Done(env, status, error);
}

// dealerSessionStep(call, session): Promise of the step's response, `complete` once the turn has ended.
napi_value SessionStep(napi_env env, napi_callback_info info)
{
    napi_value argv[2] = {nullptr, nullptr};
    Args(env, info, argv);
    auto session = Find(TheModule().sessions, IntOf(env, argv[1]));
    if (!session) {
        return Throw(env, Failure{DEALER_INVALID_ARGUMENT, "No such session"});
    }
    return Waiting(env, IntOf(env, argv[0]), [session](const dealer_cancel *cancel, Failure &failure) -> Make {
        dealer_step step{false, nullptr};
        dealer_error *error = nullptr;
        failure.status = dealer_session_step(session->handle, cancel, &step, &error);
        if (failure.status != DEALER_OK) {
            failure.message = Take(error);
            return nullptr;
        }
        Response taken = Take(step.response);
        bool complete = step.complete;
        return [taken, complete](napi_env env) { return ResponseOf(env, taken, complete); };
    });
}

// ------------------------------------------------------------------------------------------------

napi_value Register(napi_env env, napi_value exports)
{
    auto function = [](const char *name, napi_callback callback) {
        return napi_property_descriptor{name, nullptr, callback, nullptr, nullptr, nullptr, napi_default, nullptr};
    };
    napi_property_descriptor desc[] = {
        function("dealerInit", Init),
        function("dealerHead", Head),
        function("dealerChunk", Chunk),
        function("dealerFinish", Finish),
        function("dealerAddProvider", AddProvider),
        function("dealerAddModel", AddModel),
        function("dealerAddTool", AddTool),
        function("dealerToolFinish", ToolFinish),
        function("dealerCancel", Cancel),
        function("dealerStream", Stream),
        function("dealerDecide", Decide),
        function("dealerSessionCreate", SessionCreate),
        function("dealerSessionFree", SessionFree),
        function("dealerSessionSetSystem", SessionText<dealer_session_set_system>),
        function("dealerSessionSetOptions", SessionText<dealer_session_set_options>),
        function("dealerSessionAppendAssistant", SessionText<dealer_session_append_assistant>),
        function("dealerSessionAppend", SessionContent<dealer_session_append>),
        function("dealerSessionSubmit", SessionContent<dealer_session_submit>),
        function("dealerSessionSetTools", SessionSetTools),
        function("dealerSessionStep", SessionStep),
    };
    if (napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc) != napi_ok) {
        OH_LOG_ERROR(LOG_APP, "cannot define the dealer functions");
    }
    return exports;
}

}  // namespace

EXTERN_C_START
// napi_module_register takes a non-const pointer and keeps it.
static napi_module g_module = {  // NOLINT(cppcoreguidelines-avoid-non-const-global-variables)
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Register,
    .nm_modname = "dealer",
    .nm_priv = nullptr,
    .reserved = {nullptr},
};

__attribute__((constructor)) void RegisterDealer(void)
{
    napi_module_register(&g_module);
}
EXTERN_C_END
