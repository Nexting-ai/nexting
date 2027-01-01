#pragma once

// The portable terminal validator resolves "json.hpp" through this include path
// on Linux. Windows resolves it from the dependency in its own build.
#include <nlohmann/json.hpp>
