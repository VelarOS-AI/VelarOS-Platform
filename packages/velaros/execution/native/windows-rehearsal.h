#pragma once

#include <windows.h>

// The profile is scoped to one rehearsal. Its SID is the only principal added to
// the writable roots. The launch attributes never grant the broad app group.
class RehearsalToken {
public:
  RehearsalToken() = default;
  ~RehearsalToken();
  RehearsalToken(const RehearsalToken&) = delete;
  RehearsalToken& operator=(const RehearsalToken&) = delete;
  bool configure(LPPROC_THREAD_ATTRIBUTE_LIST attributes, const wchar_t* profile, bool network);

private:
  SECURITY_CAPABILITIES security{};
  SID_AND_ATTRIBUTES capabilities[3]{};
  DWORD packagePolicy = 1; // PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT
};

DWORD prepareRehearsal(const wchar_t* profile, const wchar_t* root, const wchar_t* temporary);
DWORD disposeRehearsal(const wchar_t* profile);
