#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <json.hpp>
#include <iostream>
#include <thread>
#include <string>

using Json = nlohmann::json;
static HWND edit, check, list;
static std::string utf8(const std::wstring& value) {
  if (value.empty()) return {};
  const int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  std::string result(size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), result.data(), size, nullptr, nullptr);
  return result;
}
static Json state() {
  POINT p{}; GetPhysicalCursorPos(&p);
  wchar_t text[1024]{}; GetWindowTextW(edit, text, 1024);
  return {{"foreground", reinterpret_cast<uintptr_t>(GetForegroundWindow())}, {"pointer", {p.x,p.y}},
    {"text", utf8(text)}, {"checked", SendMessageW(check, BM_GETCHECK, 0, 0) == BST_CHECKED},
    {"selection", SendMessageW(list, LB_GETCURSEL, 0, 0)}};
}
static LRESULT CALLBACK procedure(HWND window, UINT message, WPARAM w, LPARAM l) {
  if (message == WM_APP + 1) {
    static bool renamed = false; renamed = !renamed;
    SetWindowTextW(window, renamed ? L"Changed owned fixture" : L"Nexting owned UIA fixture");
    std::cout << state().dump() << std::endl; return 0;
  }
  if (message == WM_APP) {
    SendMessageW(check, BM_SETCHECK, SendMessageW(check, BM_GETCHECK, 0, 0) == BST_CHECKED ? BST_UNCHECKED : BST_CHECKED, 0);
    std::cout << state().dump() << std::endl; return 0;
  }
  if (message == WM_COMMAND && LOWORD(w) == 103) {
    std::cout << state().dump() << std::endl;
    return 0;
  }
  if (message == WM_CLOSE) { DestroyWindow(window); return 0; }
  if (message == WM_DESTROY) { PostQuitMessage(0); return 0; }
  return DefWindowProcW(window, message, w, l);
}
int main(int argc, char** argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  HINSTANCE instance = GetModuleHandleW(nullptr);
  INITCOMMONCONTROLSEX controls{sizeof(controls),ICC_BAR_CLASSES};InitCommonControlsEx(&controls);
  WNDCLASSW type{}; type.lpfnWndProc = procedure; type.hInstance = instance;
  type.lpszClassName = L"NextingOwnedUIAFixture"; type.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
  RegisterClassW(&type);
  HWND window = CreateWindowExW(WS_EX_NOACTIVATE, type.lpszClassName, L"Nexting owned UIA fixture", WS_OVERLAPPEDWINDOW,
    30, 30, 520, 350, nullptr, nullptr, instance, nullptr);
  auto control = [&](LPCWSTR name, LPCWSTR title, DWORD style, int id, int x, int y, int width, int height) {
    return CreateWindowExW(0, name, title, WS_CHILD | WS_VISIBLE | style, x,y,width,height,window,reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),instance,nullptr);
  };
  edit = control(L"EDIT", L"", WS_BORDER | ES_AUTOHSCROLL, 101, 20,20,300,25);
  check = control(L"BUTTON", L"Fixture checkbox", BS_AUTOCHECKBOX, 102,20,55,250,25);
  control(L"BUTTON", L"Submit fixture", BS_PUSHBUTTON,103,20,90,200,30);
  list = control(L"LISTBOX", L"Fixture choices", WS_BORDER | LBS_NOTIFY,104,20,130,250,60);
  SendMessageW(list, LB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"First option"));
  SendMessageW(list, LB_ADDSTRING, 0, reinterpret_cast<LPARAM>(L"Second option"));
  control(L"EDIT", L"fixture-secret", WS_BORDER | ES_PASSWORD,105,20,205,250,25);
  EnableWindow(control(L"BUTTON", L"Disabled",BS_PUSHBUTTON,106,20,245,150,25),FALSE);
  HWND slider=control(TRACKBAR_CLASSW,L"Fixture slider",TBS_HORZ,107,280,130,180,35);
  SendMessageW(slider,TBM_SETRANGE,TRUE,MAKELPARAM(0,100));SendMessageW(slider,TBM_SETPOS,TRUE,25);
  const std::string mode = argc > 1 ? argv[1] : "";
  if (mode == "deep") {
    HWND parent = window;
    for (int i = 0; i < 25; i++) parent = CreateWindowExW(0, L"STATIC", L"Depth fixture", WS_CHILD | WS_VISIBLE,
      0,0,300,280,parent,nullptr,instance,nullptr);
    CreateWindowExW(0,L"BUTTON",L"Deep leaf",WS_CHILD | WS_VISIBLE,0,0,80,20,parent,nullptr,instance,nullptr);
  }
  if (mode == "wide") for (int i = 0; i < 420; i++) control(L"EDIT",L"Sibling fixture",ES_PASSWORD,1000+i,0,0,80,20);
  ShowWindow(window, SW_SHOWNOACTIVATE); UpdateWindow(window);
  std::cout << state().dump() << std::endl;
  std::thread([window] { std::string line; while (std::getline(std::cin,line)) { if(line=="toggle")PostMessageW(window,WM_APP,0,0);if(line=="rename")PostMessageW(window,WM_APP+1,0,0); } PostMessageW(window,WM_CLOSE,0,0); }).detach();
  MSG message{}; while (GetMessageW(&message,nullptr,0,0)>0) { TranslateMessage(&message); DispatchMessageW(&message); }
  return 0;
}
