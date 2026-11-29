#pragma once
#include <stdint.h>

// Keep custom argument types visible before Arduino-generated sketch prototypes.
enum class GasState { Standby, Warming, Sampling, Resting, Recovering, Fault };
void enterGasState(GasState next, uint32_t now);
