import type { Dtype, FrozenSpecContract } from '@multiops/contracts';
import {
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
} from './cann-parsers.js';
import {
  buildCaseManifest,
  classifyA5OperatorFamily,
  type A5OperatorFamily,
  type CaseManifest,
  type ManifestCase,
  type ManifestTensor,
} from './case-manifest.js';
import { genericSemanticsOf, MULTIOPS_UB_BYTE_CAPACITY } from './admission.js';

export type { A5OperatorFamily, TestCaseLike } from './case-manifest.js';
export { classifyA5OperatorFamily } from './case-manifest.js';

/**
 * ABI v2 dtype code matching `MultiOpsTensorDesc.dtype`:
 * 0=fp16, 1=bf16, 2=fp32, 3=int32, 4=int64, 5=int8, 6=uint8, 7=bool.
 *
 * FP64 and unknown dtypes return `-1`: the device ABI has no FP64 element width, and
 * silently mapping FP64 onto FP32 let kernels read/write with the wrong stride.
 * CPU golden references may still use FP64.
 */
export function mapDtypeToAbiCode(dtype: Dtype | string): number {
  const norm = dtype.trim().toUpperCase();
  switch (norm) {
    case 'FP16':
    case 'FLOAT16':
    case 'HALF':
      return 0;
    case 'BF16':
    case 'BFLOAT16':
      return 1;
    case 'FP32':
    case 'FLOAT32':
    case 'FLOAT':
      return 2;
    case 'INT32':
      return 3;
    case 'INT64':
      return 4;
    case 'INT8':
      return 5;
    case 'UINT8':
      return 6;
    case 'BOOL':
      return 7;
    default:
      return -1;
  }
}

export function isRmsNormContract(contract: FrozenSpecContract): boolean {
  return classifyA5OperatorFamily(contract.operatorName) === 'rmsnorm';
}

function toSnakeCase(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

function toKernelClassName(name: string): string {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return 'KernelCustomOp';
  }
  const pascal = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return pascal.startsWith('Kernel') ? pascal : `Kernel${pascal}`;
}

function cppFloatLiteral(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  const text = Number.isInteger(safe) ? safe.toFixed(1) : String(safe);
  return `static_cast<float>(${text})`;
}

function escapeCppStringLiteral(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

/**
 * Shared C ABI v2 header (`op_host/multiops_abi.h`) defining `MultiOpsTensorDesc`,
 * `multiops_abi_version()`, `launch_op(...)`, and lightweight `attrs_json` helpers.
 */
export function buildA5MultiOpsAbiHeader(): string {
  return `#ifndef MULTIOPS_ABI_H
#define MULTIOPS_ABI_H

#include <cctype>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

#ifndef MULTIOPS_TENSOR_DESC_DEFINED
#define MULTIOPS_TENSOR_DESC_DEFINED
struct MultiOpsTensorDesc {
  void* data;
  int64_t ndim;
  int64_t shape[8];
  int32_t dtype; // 0=fp16, 1=bf16, 2=fp32, 3=int32, 4=int64, 5=int8, 6=uint8, 7=bool
  int64_t numel;
};
#endif

#ifndef MULTIOPS_UB_BYTE_CAPACITY
// Conservative unified-buffer working-set ceiling used by the computable capacity checks.
#define MULTIOPS_UB_BYTE_CAPACITY 196608
#endif

extern "C" int multiops_abi_version();
extern "C" int launch_op(
  int32_t num_inputs, const MultiOpsTensorDesc* inputs,
  int32_t num_outputs, MultiOpsTensorDesc* outputs,
  const char* attrs_json, void* stream
);

inline bool multiops_dtype_supported(int32_t dtype) {
  return dtype >= 0 && dtype <= 7;
}

inline size_t multiops_dtype_size(int32_t dtype) {  switch (dtype) {
    case 0: // fp16
    case 1: // bf16
      return 2;
    case 2: // fp32
    case 3: // int32
      return 4;
    case 4: // int64
      return 8;
    case 5: // int8
    case 6: // uint8
    case 7: // bool
      return 1;
    default:
      return 0; // unsupported dtype: callers must reject before allocating
  }
}

// Single source of truth for UB byte budgets: every buffer is aligned to 32 bytes.
inline size_t multiops_align32_bytes(size_t bytes) {
  return (bytes + 31u) & ~static_cast<size_t>(31u);
}

inline int64_t multiops_desc_numel(const MultiOpsTensorDesc& desc) {
  if (desc.numel > 0) {
    return desc.numel;
  }
  if (desc.ndim <= 0) {
    return 1;
  }
  int64_t total = 1;
  const int64_t dims = desc.ndim > 8 ? 8 : desc.ndim;
  for (int64_t i = 0; i < dims; i++) {
    total *= (desc.shape[i] > 0 ? desc.shape[i] : 1);
  }
  return total;
}

inline const char* multiops_find_json_value(const char* attrs_json, const char* key) {
  if (attrs_json == nullptr || key == nullptr || key[0] == '\\0') {
    return nullptr;
  }
  const size_t keyLen = std::strlen(key);
  const char* p = attrs_json;
  while ((p = std::strstr(p, key)) != nullptr) {
    const bool leftQuoted = (p > attrs_json && p[-1] == '"');
    const char* afterKey = p + keyLen;
    if (leftQuoted && *afterKey == '"') {
      const char* cur = afterKey + 1;
      while (*cur != '\\0' && std::isspace(static_cast<unsigned char>(*cur))) {
        cur++;
      }
      if (*cur == ':') {
        cur++;
        while (*cur != '\\0' && std::isspace(static_cast<unsigned char>(*cur))) {
          cur++;
        }
        return cur;
      }
    }
    p = afterKey;
  }
  return nullptr;
}

inline double multiops_parse_attr_double(const char* attrs_json, const char* key, double fallback) {
  const char* val = multiops_find_json_value(attrs_json, key);
  if (val == nullptr) {
    return fallback;
  }
  char* endPtr = nullptr;
  const double parsed = std::strtod(val, &endPtr);
  if (endPtr == val) {
    return fallback;
  }
  return parsed;
}

inline int64_t multiops_parse_attr_int64(const char* attrs_json, const char* key, int64_t fallback) {
  const char* val = multiops_find_json_value(attrs_json, key);
  if (val == nullptr) {
    return fallback;
  }
  char* endPtr = nullptr;
  const long long parsed = std::strtoll(val, &endPtr, 10);
  if (endPtr == val) {
    return fallback;
  }
  return static_cast<int64_t>(parsed);
}

inline bool multiops_parse_attr_bool(const char* attrs_json, const char* key, bool fallback) {
  const char* val = multiops_find_json_value(attrs_json, key);
  if (val == nullptr) {
    return fallback;
  }
  if (std::strncmp(val, "true", 4) == 0) {
    return true;
  }
  if (std::strncmp(val, "false", 5) == 0) {
    return false;
  }
  return fallback;
}

#endif  // MULTIOPS_ABI_H
`;
}

function buildRmsNormV2Kernel(contract: FrozenSpecContract, snakeName: string): string {
  const rawEps = contract.attributes?.eps;
  const epsDefault = typeof rawEps === 'number' && Number.isFinite(rawEps) ? rawEps : 1e-6;
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>
#include <type_traits>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

// Mixed precision: T is the activation/output element type, TW the weight element type.
// The desktop RmsNorm template publishes FP16 x with an FP32 weight; both are supported
// without reinterpreting one as the other.
template <typename T, typename TW>
class KernelRmsNorm {
public:
  __aicore__ inline KernelRmsNorm() {}

  __aicore__ inline void Init(
      GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
    this->rows = rows;
    this->cols = cols;
    this->eps = eps;
    this->hasWeight = hasWeight;

    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t rowsPerCore = rows / blockNum;
    uint64_t remainder = rows % blockNum;
    this->startRow = blockIdx * rowsPerCore + (blockIdx < remainder ? blockIdx : remainder);
    this->coreRows = rowsPerCore + (blockIdx < remainder ? 1 : 0);

    uint64_t offset = this->startRow * cols;
    uint64_t totalLen = this->coreRows * cols;
    if (this->coreRows > 0) {
      xGm.SetGlobalBuffer((__gm__ T*)x + offset, totalLen);
      if (hasWeight != 0) {
        wGm.SetGlobalBuffer((__gm__ TW*)weight, cols);
      }
      yGm.SetGlobalBuffer((__gm__ T*)y + offset, totalLen);
    }

    uint32_t alignedCols = static_cast<uint32_t>(((cols + 15) / 16) * 16);
    if (alignedCols < 16) {
      alignedCols = 16;
    }
    this->alignedCols = alignedCols;
    pipe.InitBuffer(inQueueX, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(inQueueW, BUFFER_NUM, alignedCols * sizeof(TW));
    pipe.InitBuffer(outQueueY, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(bufX32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufW32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufSq, alignedCols * sizeof(float));
    pipe.InitBuffer(bufSum, 32);
    pipe.InitBuffer(bufTmp, alignedCols * sizeof(float));
  }

  __aicore__ inline void Process() {
    if (this->coreRows == 0 || this->cols == 0) {
      return;
    }

    const DataCopyExtParams rowCopyParams{
        1, static_cast<uint32_t>(this->cols * sizeof(T)), 0, 0, 0};
    const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};
    const DataCopyExtParams rowCopyParamsW{
        1, static_cast<uint32_t>(this->cols * sizeof(TW)), 0, 0, 0};
    const DataCopyPadExtParams<TW> padParamsW{false, 0, 0, 0};

    LocalTensor<float> w32 = bufW32.Get<float>();
    if (this->hasWeight != 0) {
      LocalTensor<TW> wLocalIn = inQueueW.AllocTensor<TW>();
      DataCopyPad(wLocalIn, wGm, rowCopyParamsW, padParamsW);
      inQueueW.EnQue(wLocalIn);
      LocalTensor<TW> wLocal = inQueueW.DeQue<TW>();
      if constexpr (std::is_same_v<TW, float>) {
        Adds(w32, wLocal, 0.0f, this->cols);
      } else {
        Cast(w32, wLocal, RoundMode::CAST_NONE, this->cols);
      }
      inQueueW.FreeTensor(wLocal);
    } else {
      Duplicate(w32, 1.0f, this->cols);
    }

    const float invCols = 1.0f / static_cast<float>(static_cast<int64_t>(this->cols));
    for (uint64_t r = 0; r < this->coreRows; r++) {
      LocalTensor<T> xLocalIn = inQueueX.AllocTensor<T>();
      DataCopyPad(xLocalIn, xGm[r * this->cols], rowCopyParams, padParams);
      inQueueX.EnQue(xLocalIn);

      LocalTensor<T> xLocal = inQueueX.DeQue<T>();
      LocalTensor<float> x32 = bufX32.Get<float>();
      LocalTensor<float> sq32 = bufSq.Get<float>();
      LocalTensor<float> sum32 = bufSum.Get<float>();
      LocalTensor<float> tmp32 = bufTmp.Get<float>();

      if constexpr (std::is_same_v<T, float>) {
        Adds(x32, xLocal, 0.0f, this->cols);
      } else {
        Cast(x32, xLocal, RoundMode::CAST_NONE, this->cols);
      }
      inQueueX.FreeTensor(xLocal);
      PipeBarrier<PIPE_V>();

      Mul(sq32, x32, x32, this->cols);
      PipeBarrier<PIPE_V>();
      ReduceSum<float>(sum32, sq32, tmp32, this->cols);
      PipeBarrier<PIPE_V>();

      Muls(sum32, sum32, invCols, 8);
      PipeBarrier<PIPE_V>();
      Adds(sum32, sum32, this->eps, 8);
      PipeBarrier<PIPE_V>();
      Sqrt(sum32, sum32, 8);
      PipeBarrier<PIPE_V>();

      float rmsVal = sum32.GetValue(0);
      float invRmsVal = rmsVal > 0.0f ? (1.0f / rmsVal) : 0.0f;
      Muls(x32, x32, invRmsVal, this->cols);
      PipeBarrier<PIPE_V>();
      Mul(x32, x32, w32, this->cols);
      PipeBarrier<PIPE_V>();

      LocalTensor<T> yLocal = outQueueY.AllocTensor<T>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(yLocal, x32, 0.0f, this->cols);
      } else {
        Cast(yLocal, x32, RoundMode::CAST_ROUND, this->cols);
      }
      outQueueY.EnQue<T>(yLocal);

      LocalTensor<T> yLocalOut = outQueueY.DeQue<T>();
      DataCopyPad(yGm[r * this->cols], yLocalOut, rowCopyParams);
      outQueueY.FreeTensor(yLocalOut);
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueW;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueY;
  TBuf<QuePosition::VECCALC> bufX32, bufW32, bufSq, bufSum, bufTmp;
  GlobalTensor<T> xGm, yGm;
  GlobalTensor<TW> wGm;
  uint64_t rows = 0;
  uint64_t cols = 0;
  uint32_t alignedCols = 0;
  uint64_t startRow = 0;
  uint64_t coreRows = 0;
  uint32_t hasWeight = 1;
  float eps = ${cppFloatLiteral(epsDefault)};
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_w_fp16_kernel(
    GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelRmsNorm<half, half> op;
  op.Init(x, weight, y, rows, cols, eps, hasWeight);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp16_w_fp32_kernel(
    GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelRmsNorm<half, float> op;
  op.Init(x, weight, y, rows, cols, eps, hasWeight);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_w_bf16_kernel(
    GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelRmsNorm<bfloat16_t, bfloat16_t> op;
  op.Init(x, weight, y, rows, cols, eps, hasWeight);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_w_fp32_kernel(
    GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelRmsNorm<bfloat16_t, float> op;
  op.Init(x, weight, y, rows, cols, eps, hasWeight);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_w_fp32_kernel(
    GM_ADDR x, GM_ADDR weight, GM_ADDR y, uint64_t rows, uint64_t cols, float eps, uint32_t hasWeight) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelRmsNorm<float, float> op;
  op.Init(x, weight, y, rows, cols, eps, hasWeight);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* attrs_json, void* stream) {
  if (num_inputs < 1 || num_inputs > 2 || inputs == nullptr || num_outputs != 1 || outputs == nullptr) {
    return -1;
  }
  const MultiOpsTensorDesc& x = inputs[0];
  const MultiOpsTensorDesc& y = outputs[0];

  // ABI admission guard: reject FP64/unknown dtypes, rank > 8 and malformed shapes
  // instead of silently reinterpreting element widths.
  if (x.ndim < 1 || x.ndim > 8) {
    return -12;
  }
  if (!multiops_dtype_supported(x.dtype) || x.dtype > 2) {
    return -13;
  }
  if (y.dtype != x.dtype) {
    return -14;
  }
  int64_t cols = x.shape[x.ndim - 1];
  int64_t rows = 1;
  for (int64_t d = 0; d + 1 < x.ndim; d++) {
    rows *= x.shape[d];
  }
  if (rows <= 0 || cols <= 0) {
    return -15;
  }
  if (multiops_desc_numel(y) != rows * cols) {
    return -16;
  }
  const uint32_t hasWeight = num_inputs >= 2 ? 1u : 0u;
  int32_t weightDtype = x.dtype;
  if (hasWeight != 0) {
    weightDtype = inputs[1].dtype;
    if (weightDtype != x.dtype) {
      // Only the published mixed-precision forms are accepted: fp16/bf16 x with fp32 weight.
      if (!(weightDtype == 2 && x.dtype != 2)) {
        return -17;
      }
    }
    if (multiops_desc_numel(inputs[1]) != cols) {
      return -18;
    }
  }
  const uint64_t alignedCols = static_cast<uint64_t>(((cols + 15) / 16) * 16);
  const uint64_t elemBytes = x.dtype == 2 ? 4 : 2;
  const uint64_t wElemBytes = weightDtype == 2 ? 4 : 2;
  // inQueueX/outQueueY (T) + inQueueW (TW) + bufX32/bufW32/bufSq/bufTmp, each 32B aligned.
  const uint64_t ubBytes =
      multiops_align32_bytes(alignedCols * elemBytes) * 2 +
      multiops_align32_bytes(alignedCols * wElemBytes) +
      multiops_align32_bytes(alignedCols * sizeof(float)) * 4 + 32;
  if (ubBytes > MULTIOPS_UB_BYTE_CAPACITY) {
    return -19; // computable UB capacity upper bound exceeded
  }
  void* weightPtr = hasWeight ? inputs[1].data : x.data;
  void* yPtr = y.data;
  const float eps = static_cast<float>(multiops_parse_attr_double(attrs_json, "eps", ${cppFloatLiteral(epsDefault)}));
  const uint32_t blockDim = rows < 8 ? static_cast<uint32_t>(rows) : 8u;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);

  if (x.dtype == 2) {
    ${snakeName}_fp32_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(weightPtr), static_cast<uint8_t*>(yPtr),
        static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasWeight);
  } else if (x.dtype == 1) {
    if (weightDtype == 2) {
      ${snakeName}_bf16_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(weightPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasWeight);
    } else {
      ${snakeName}_bf16_w_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(weightPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasWeight);
    }
  } else {
    if (weightDtype == 2) {
      ${snakeName}_fp16_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(weightPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasWeight);
    } else {
      ${snakeName}_fp16_w_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(weightPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasWeight);
    }
  }
  return 0;
}
#endif
`;
}

function buildMatMulV2Kernel(snakeName: string): string {
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>
#include <type_traits>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

template <typename T>
class KernelMatMul {
public:
  __aicore__ inline KernelMatMul() {}

  __aicore__ inline void Init(
      GM_ADDR a, GM_ADDR b, GM_ADDR c, uint64_t batch, uint64_t m, uint64_t k, uint64_t n) {
    this->batch = batch;
    this->m = m;
    this->k = k;
    this->n = n;

    uint64_t totalRows = batch * m;
    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t rowsPerCore = totalRows / blockNum;
    uint64_t rem = totalRows % blockNum;
    this->startRow = blockIdx * rowsPerCore + (blockIdx < rem ? blockIdx : rem);
    this->coreRows = rowsPerCore + (blockIdx < rem ? 1 : 0);

    aGm.SetGlobalBuffer((__gm__ T*)a, batch * m * k);
    bGm.SetGlobalBuffer((__gm__ T*)b, batch * k * n);
    cGm.SetGlobalBuffer((__gm__ T*)c, batch * m * n);

    uint32_t alignedN = static_cast<uint32_t>(((n + 15) / 16) * 16);
    if (alignedN < 16) {
      alignedN = 16;
    }
    this->alignedN = alignedN;
    pipe.InitBuffer(inQueueB, BUFFER_NUM, alignedN * sizeof(T));
    pipe.InitBuffer(outQueueC, BUFFER_NUM, alignedN * sizeof(T));
    pipe.InitBuffer(bufB32, alignedN * sizeof(float));
    pipe.InitBuffer(bufAcc, alignedN * sizeof(float));
  }

  __aicore__ inline void Process() {
    if (this->coreRows == 0 || this->m == 0 || this->k == 0 || this->n == 0) {
      return;
    }
    const DataCopyExtParams bRowParams{
        1, static_cast<uint32_t>(this->n * sizeof(T)), 0, 0, 0};
    const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};

    for (uint64_t r = 0; r < this->coreRows; r++) {
      uint64_t globalRow = this->startRow + r;
      uint64_t bIdx = globalRow / this->m;
      uint64_t rowInBatch = globalRow % this->m;
      uint64_t aRowOffset = (bIdx * this->m + rowInBatch) * this->k;
      uint64_t bBatchOffset = bIdx * this->k * this->n;
      uint64_t cRowOffset = globalRow * this->n;

      LocalTensor<float> acc32 = bufAcc.Get<float>();
      Duplicate(acc32, 0.0f, this->n);
      PipeBarrier<PIPE_V>();

      for (uint64_t kk = 0; kk < this->k; kk++) {
        float aVal = static_cast<float>(aGm.GetValue(aRowOffset + kk));

        LocalTensor<T> bIn = inQueueB.AllocTensor<T>();
        DataCopyPad(bIn, bGm[bBatchOffset + kk * this->n], bRowParams, padParams);
        inQueueB.EnQue(bIn);

        LocalTensor<T> bLoc = inQueueB.DeQue<T>();
        LocalTensor<float> b32 = bufB32.Get<float>();
        if constexpr (std::is_same_v<T, float>) {
          Adds(b32, bLoc, 0.0f, this->n);
        } else {
          Cast(b32, bLoc, RoundMode::CAST_NONE, this->n);
        }
        inQueueB.FreeTensor(bLoc);
        PipeBarrier<PIPE_V>();

        Axpy(acc32, b32, aVal, this->n);
        PipeBarrier<PIPE_V>();
      }

      LocalTensor<T> cOut = outQueueC.AllocTensor<T>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(cOut, acc32, 0.0f, this->n);
      } else {
        Cast(cOut, acc32, RoundMode::CAST_ROUND, this->n);
      }
      outQueueC.EnQue<T>(cOut);

      LocalTensor<T> cReady = outQueueC.DeQue<T>();
      DataCopyPad(cGm[cRowOffset], cReady, bRowParams);
      outQueueC.FreeTensor(cReady);
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueB;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueC;
  TBuf<QuePosition::VECCALC> bufB32, bufAcc;
  GlobalTensor<T> aGm, bGm, cGm;
  uint64_t batch = 1;
  uint64_t m = 0;
  uint64_t k = 0;
  uint64_t n = 0;
  uint32_t alignedN = 16;
  uint64_t startRow = 0;
  uint64_t coreRows = 0;
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_kernel(
    GM_ADDR a, GM_ADDR b, GM_ADDR c, uint64_t batch, uint64_t m, uint64_t k, uint64_t n) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelMatMul<half> op;
  op.Init(a, b, c, batch, m, k, n);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_kernel(
    GM_ADDR a, GM_ADDR b, GM_ADDR c, uint64_t batch, uint64_t m, uint64_t k, uint64_t n) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelMatMul<bfloat16_t> op;
  op.Init(a, b, c, batch, m, k, n);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_kernel(
    GM_ADDR a, GM_ADDR b, GM_ADDR c, uint64_t batch, uint64_t m, uint64_t k, uint64_t n) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelMatMul<float> op;
  op.Init(a, b, c, batch, m, k, n);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* /*attrs_json*/, void* stream) {
  if (num_inputs < 2 || inputs == nullptr || num_outputs != 1 || outputs == nullptr) {
    return -1;
  }
  const MultiOpsTensorDesc& a = inputs[0];
  const MultiOpsTensorDesc& b = inputs[1];
  const MultiOpsTensorDesc& c = outputs[0];

  // MatMul admission: rank/2D-or-batched-broadcast-free layout, dtype agreement,
  // and strict K-contraction matching before any pointer is dereferenced.
  if (a.ndim < 2 || b.ndim < 2 || c.ndim < 2 || a.ndim > 8 || b.ndim > 8 || c.ndim > 8) {
    return -20;
  }
  if (!multiops_dtype_supported(a.dtype) || a.dtype > 2) {
    return -21;
  }
  if (b.dtype != a.dtype || c.dtype != a.dtype) {
    return -22;
  }
  int64_t m = a.shape[a.ndim - 2];
  int64_t k = a.shape[a.ndim - 1];
  int64_t kRight = b.shape[b.ndim - 2];
  int64_t n = b.shape[b.ndim - 1];
  if (k != kRight) {
    return -23;
  }
  int64_t batchA = 1;
  for (int64_t d = 0; d + 2 < a.ndim; d++) batchA *= a.shape[d];
  int64_t batchB = 1;
  for (int64_t d = 0; d + 2 < b.ndim; d++) batchB *= b.shape[d];
  // Equal batch products alone are not enough: compare every declared batch axis.
  const int64_t batchRank = a.ndim - 2;
  if (b.ndim - 2 != batchRank) {
    return -24;
  }
  for (int64_t d = 0; d < batchRank; d++) {
    if (a.shape[d] != b.shape[d]) return -24;
  }
  if (batchA != batchB) {
    return -24;
  }
  if (c.ndim != a.ndim) {
    return -25;
  }
  for (int64_t d = 0; d + 2 < a.ndim; d++) {
    if (c.shape[d] != a.shape[d]) return -25;
  }
  if (c.shape[c.ndim - 2] != m || c.shape[c.ndim - 1] != n) {
    return -25;
  }
  if (m <= 0 || k <= 0 || n <= 0) {
    return -26;
  }
  const uint64_t alignedN = static_cast<uint64_t>(((n + 15) / 16) * 16);
  const uint64_t elemBytes = a.dtype == 2 ? 4 : 2;
  const uint64_t ubBytes =
      multiops_align32_bytes(alignedN * elemBytes) * 2 +
      multiops_align32_bytes(alignedN * sizeof(float)) * 2 + 32;
  if (ubBytes > MULTIOPS_UB_BYTE_CAPACITY) {
    return -27; // computable UB capacity upper bound exceeded
  }
  int64_t totalRows = batchA * m;
  uint32_t blockDim = totalRows < 8 ? static_cast<uint32_t>(totalRows) : 8u;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);

  if (a.dtype == 2) {
    ${snakeName}_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(a.data), static_cast<uint8_t*>(b.data), static_cast<uint8_t*>(c.data),
        static_cast<uint64_t>(batchA), static_cast<uint64_t>(m), static_cast<uint64_t>(k), static_cast<uint64_t>(n));
  } else if (a.dtype == 1) {
    ${snakeName}_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(a.data), static_cast<uint8_t*>(b.data), static_cast<uint8_t*>(c.data),
        static_cast<uint64_t>(batchA), static_cast<uint64_t>(m), static_cast<uint64_t>(k), static_cast<uint64_t>(n));
  } else {
    ${snakeName}_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(a.data), static_cast<uint8_t*>(b.data), static_cast<uint8_t*>(c.data),
        static_cast<uint64_t>(batchA), static_cast<uint64_t>(m), static_cast<uint64_t>(k), static_cast<uint64_t>(n));
  }
  return 0;
}
#endif
`;
}

function buildLayerNormV2Kernel(contract: FrozenSpecContract, snakeName: string): string {
  const rawEps = contract.attributes?.eps;
  const epsDefault = typeof rawEps === 'number' && Number.isFinite(rawEps) ? rawEps : 1e-5;
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>
#include <type_traits>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

// Mixed precision: T is the activation/output element type, TW the gamma/beta element
// type. The desktop LayerNorm template publishes FP16 x with FP32 gamma/beta.
template <typename T, typename TW>
class KernelLayerNorm {
public:
  __aicore__ inline KernelLayerNorm() {}

  __aicore__ inline void Init(
      GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
      uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
    this->rows = rows;
    this->cols = cols;
    this->eps = eps;
    this->hasGamma = hasGamma;
    this->hasBeta = hasBeta;

    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t rowsPerCore = rows / blockNum;
    uint64_t rem = rows % blockNum;
    this->startRow = blockIdx * rowsPerCore + (blockIdx < rem ? blockIdx : rem);
    this->coreRows = rowsPerCore + (blockIdx < rem ? 1 : 0);

    uint64_t offset = this->startRow * cols;
    uint64_t totalLen = this->coreRows * cols;
    if (this->coreRows > 0) {
      xGm.SetGlobalBuffer((__gm__ T*)x + offset, totalLen);
      if (hasGamma != 0) {
        gGm.SetGlobalBuffer((__gm__ TW*)gamma, cols);
      }
      if (hasBeta != 0) {
        bGm.SetGlobalBuffer((__gm__ TW*)beta, cols);
      }
      yGm.SetGlobalBuffer((__gm__ T*)y + offset, totalLen);
    }

    uint32_t alignedCols = static_cast<uint32_t>(((cols + 15) / 16) * 16);
    if (alignedCols < 16) {
      alignedCols = 16;
    }
    this->alignedCols = alignedCols;
    pipe.InitBuffer(inQueueX, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(inQueueG, BUFFER_NUM, alignedCols * sizeof(TW));
    pipe.InitBuffer(inQueueB, BUFFER_NUM, alignedCols * sizeof(TW));
    pipe.InitBuffer(outQueueY, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(bufX32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufG32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufB32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufDiff, alignedCols * sizeof(float));
    pipe.InitBuffer(bufSq, alignedCols * sizeof(float));
    pipe.InitBuffer(bufSum, 32);
    pipe.InitBuffer(bufTmp, alignedCols * sizeof(float));
  }

  __aicore__ inline void Process() {
    if (this->coreRows == 0 || this->cols == 0) {
      return;
    }
    const DataCopyExtParams rowCopyParams{
        1, static_cast<uint32_t>(this->cols * sizeof(T)), 0, 0, 0};
    const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};
    const DataCopyExtParams rowCopyParamsW{
        1, static_cast<uint32_t>(this->cols * sizeof(TW)), 0, 0, 0};
    const DataCopyPadExtParams<TW> padParamsW{false, 0, 0, 0};

    LocalTensor<float> g32 = bufG32.Get<float>();
    if (this->hasGamma != 0) {
      LocalTensor<TW> gIn = inQueueG.AllocTensor<TW>();
      DataCopyPad(gIn, gGm, rowCopyParamsW, padParamsW);
      inQueueG.EnQue(gIn);
      LocalTensor<TW> gLoc = inQueueG.DeQue<TW>();
      if constexpr (std::is_same_v<TW, float>) {
        Adds(g32, gLoc, 0.0f, this->cols);
      } else {
        Cast(g32, gLoc, RoundMode::CAST_NONE, this->cols);
      }
      inQueueG.FreeTensor(gLoc);
    } else {
      Duplicate(g32, 1.0f, this->cols);
    }

    LocalTensor<float> b32 = bufB32.Get<float>();
    if (this->hasBeta != 0) {
      LocalTensor<TW> bIn = inQueueB.AllocTensor<TW>();
      DataCopyPad(bIn, bGm, rowCopyParamsW, padParamsW);
      inQueueB.EnQue(bIn);
      LocalTensor<TW> bLoc = inQueueB.DeQue<TW>();
      if constexpr (std::is_same_v<TW, float>) {
        Adds(b32, bLoc, 0.0f, this->cols);
      } else {
        Cast(b32, bLoc, RoundMode::CAST_NONE, this->cols);
      }
      inQueueB.FreeTensor(bLoc);
    } else {
      Duplicate(b32, 0.0f, this->cols);
    }

    const float invCols = 1.0f / static_cast<float>(static_cast<int64_t>(this->cols));
    for (uint64_t r = 0; r < this->coreRows; r++) {
      LocalTensor<T> xIn = inQueueX.AllocTensor<T>();
      DataCopyPad(xIn, xGm[r * this->cols], rowCopyParams, padParams);
      inQueueX.EnQue(xIn);

      LocalTensor<T> xLoc = inQueueX.DeQue<T>();
      LocalTensor<float> x32 = bufX32.Get<float>();
      LocalTensor<float> diff32 = bufDiff.Get<float>();
      LocalTensor<float> sq32 = bufSq.Get<float>();
      LocalTensor<float> sum32 = bufSum.Get<float>();
      LocalTensor<float> tmp32 = bufTmp.Get<float>();

      if constexpr (std::is_same_v<T, float>) {
        Adds(x32, xLoc, 0.0f, this->cols);
      } else {
        Cast(x32, xLoc, RoundMode::CAST_NONE, this->cols);
      }
      inQueueX.FreeTensor(xLoc);
      PipeBarrier<PIPE_V>();

      ReduceSum<float>(sum32, x32, tmp32, this->cols);
      PipeBarrier<PIPE_V>();
      float meanVal = sum32.GetValue(0) * invCols;

      Adds(diff32, x32, -meanVal, this->cols);
      PipeBarrier<PIPE_V>();
      Mul(sq32, diff32, diff32, this->cols);
      PipeBarrier<PIPE_V>();
      ReduceSum<float>(sum32, sq32, tmp32, this->cols);
      PipeBarrier<PIPE_V>();

      Muls(sum32, sum32, invCols, 8);
      PipeBarrier<PIPE_V>();
      Adds(sum32, sum32, this->eps, 8);
      PipeBarrier<PIPE_V>();
      Sqrt(sum32, sum32, 8);
      PipeBarrier<PIPE_V>();

      float stdVal = sum32.GetValue(0);
      float invStd = stdVal > 0.0f ? (1.0f / stdVal) : 0.0f;
      Muls(diff32, diff32, invStd, this->cols);
      PipeBarrier<PIPE_V>();
      Mul(diff32, diff32, g32, this->cols);
      PipeBarrier<PIPE_V>();
      Add(diff32, diff32, b32, this->cols);
      PipeBarrier<PIPE_V>();

      LocalTensor<T> yLoc = outQueueY.AllocTensor<T>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(yLoc, diff32, 0.0f, this->cols);
      } else {
        Cast(yLoc, diff32, RoundMode::CAST_ROUND, this->cols);
      }
      outQueueY.EnQue<T>(yLoc);

      LocalTensor<T> yOut = outQueueY.DeQue<T>();
      DataCopyPad(yGm[r * this->cols], yOut, rowCopyParams);
      outQueueY.FreeTensor(yOut);
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueG;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueB;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueY;
  TBuf<QuePosition::VECCALC> bufX32, bufG32, bufB32, bufDiff, bufSq, bufSum, bufTmp;
  GlobalTensor<T> xGm, yGm;
  GlobalTensor<TW> gGm, bGm;
  uint64_t rows = 0;
  uint64_t cols = 0;
  uint32_t alignedCols = 16;
  uint64_t startRow = 0;
  uint64_t coreRows = 0;
  uint32_t hasGamma = 0;
  uint32_t hasBeta = 0;
  float eps = ${cppFloatLiteral(epsDefault)};
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_w_fp16_kernel(
    GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
    uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelLayerNorm<half, half> op;
  op.Init(x, gamma, beta, y, rows, cols, eps, hasGamma, hasBeta);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp16_w_fp32_kernel(
    GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
    uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelLayerNorm<half, float> op;
  op.Init(x, gamma, beta, y, rows, cols, eps, hasGamma, hasBeta);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_w_bf16_kernel(
    GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
    uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelLayerNorm<bfloat16_t, bfloat16_t> op;
  op.Init(x, gamma, beta, y, rows, cols, eps, hasGamma, hasBeta);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_w_fp32_kernel(
    GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
    uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelLayerNorm<bfloat16_t, float> op;
  op.Init(x, gamma, beta, y, rows, cols, eps, hasGamma, hasBeta);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_w_fp32_kernel(
    GM_ADDR x, GM_ADDR gamma, GM_ADDR beta, GM_ADDR y,
    uint64_t rows, uint64_t cols, float eps, uint32_t hasGamma, uint32_t hasBeta) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelLayerNorm<float, float> op;
  op.Init(x, gamma, beta, y, rows, cols, eps, hasGamma, hasBeta);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* attrs_json, void* stream) {
  if (num_inputs < 1 || num_inputs > 3 || inputs == nullptr || num_outputs != 1 || outputs == nullptr) {
    return -1;
  }
  const MultiOpsTensorDesc& x = inputs[0];
  const MultiOpsTensorDesc& y = outputs[0];

  if (x.ndim < 1 || x.ndim > 8) {
    return -30;
  }
  if (!multiops_dtype_supported(x.dtype) || x.dtype > 2) {
    return -31;
  }
  if (y.dtype != x.dtype) {
    return -32;
  }
  int64_t cols = x.shape[x.ndim - 1];
  int64_t rows = 1;
  for (int64_t d = 0; d + 1 < x.ndim; d++) {
    rows *= x.shape[d];
  }
  if (rows <= 0 || cols <= 0) {
    return -33;
  }
  if (multiops_desc_numel(y) != rows * cols) {
    return -34;
  }
  const uint32_t hasGamma = num_inputs >= 2 ? 1u : 0u;
  const uint32_t hasBeta = num_inputs >= 3 ? 1u : 0u;
  // The affine dtype is determined by the FIRST present affine tensor (gamma or beta);
  // subsequent affine tensors must agree. Initialising from x.dtype rejected valid
  // FP16 x + FP32 gamma/beta mixed precision before it could reach the mixed kernel.
  int32_t affineDtype = x.dtype;
  bool affineSeen = false;
  for (int32_t idx = 1; idx < num_inputs; idx++) {
    const int32_t dt = inputs[idx].dtype;
    if (dt != x.dtype) {
      if (!(dt == 2 && x.dtype != 2)) {
        return -35;
      }
    }
    if (multiops_desc_numel(inputs[idx]) != cols) {
      return -36;
    }
    if (!affineSeen) {
      affineDtype = dt;
      affineSeen = true;
    } else if (affineDtype != dt) {
      return -37; // gamma and beta must share one element type
    }
  }
  const uint64_t alignedCols = static_cast<uint64_t>(((cols + 15) / 16) * 16);
  const uint64_t elemBytes = x.dtype == 2 ? 4 : 2;
  const uint64_t affineBytes = affineDtype == 2 ? 4 : 2;
  // All six whole-row float temporaries (X32, G32, B32, Diff, Sq, Tmp), both queues and
  // the scalar sum buffer, each 32B aligned byte-for-byte (same formula as admission.ts).
  const uint64_t ubBytes =
      multiops_align32_bytes(alignedCols * elemBytes) * 2 +
      multiops_align32_bytes(alignedCols * affineBytes) * 2 +
      multiops_align32_bytes(alignedCols * sizeof(float)) * 6 + 32;
  if (ubBytes > MULTIOPS_UB_BYTE_CAPACITY) {
    return -38; // computable UB capacity upper bound exceeded
  }
  void* gammaPtr = hasGamma ? inputs[1].data : x.data;
  void* betaPtr = hasBeta ? inputs[2].data : x.data;
  void* yPtr = y.data;
  const float eps = static_cast<float>(multiops_parse_attr_double(attrs_json, "eps", ${cppFloatLiteral(epsDefault)}));
  uint32_t blockDim = rows < 8 ? static_cast<uint32_t>(rows) : 8u;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);

  if (x.dtype == 2) {
    ${snakeName}_fp32_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(gammaPtr),
        static_cast<uint8_t*>(betaPtr), static_cast<uint8_t*>(yPtr),
        static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasGamma, hasBeta);
  } else if (x.dtype == 1) {
    if (affineDtype == 2) {
      ${snakeName}_bf16_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(gammaPtr),
          static_cast<uint8_t*>(betaPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasGamma, hasBeta);
    } else {
      ${snakeName}_bf16_w_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(gammaPtr),
          static_cast<uint8_t*>(betaPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasGamma, hasBeta);
    }
  } else {
    if (affineDtype == 2) {
      ${snakeName}_fp16_w_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(gammaPtr),
          static_cast<uint8_t*>(betaPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasGamma, hasBeta);
    } else {
      ${snakeName}_fp16_w_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
          static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(gammaPtr),
          static_cast<uint8_t*>(betaPtr), static_cast<uint8_t*>(yPtr),
          static_cast<uint64_t>(rows), static_cast<uint64_t>(cols), eps, hasGamma, hasBeta);
    }
  }
  return 0;
}
#endif
`;
}

function buildSoftmaxV2Kernel(snakeName: string): string {
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>
#include <type_traits>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

template <typename T>
class KernelSoftmax {
public:
  __aicore__ inline KernelSoftmax() {}

  __aicore__ inline void Init(GM_ADDR x, GM_ADDR y, uint64_t rows, uint64_t cols) {
    this->rows = rows;
    this->cols = cols;

    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t rowsPerCore = rows / blockNum;
    uint64_t rem = rows % blockNum;
    this->startRow = blockIdx * rowsPerCore + (blockIdx < rem ? blockIdx : rem);
    this->coreRows = rowsPerCore + (blockIdx < rem ? 1 : 0);

    uint64_t offset = this->startRow * cols;
    uint64_t totalLen = this->coreRows * cols;
    if (this->coreRows > 0) {
      xGm.SetGlobalBuffer((__gm__ T*)x + offset, totalLen);
      yGm.SetGlobalBuffer((__gm__ T*)y + offset, totalLen);
    }

    uint32_t alignedCols = static_cast<uint32_t>(((cols + 15) / 16) * 16);
    if (alignedCols < 16) {
      alignedCols = 16;
    }
    this->alignedCols = alignedCols;
    pipe.InitBuffer(inQueueX, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(outQueueY, BUFFER_NUM, alignedCols * sizeof(T));
    pipe.InitBuffer(bufX32, alignedCols * sizeof(float));
    pipe.InitBuffer(bufExp, alignedCols * sizeof(float));
    pipe.InitBuffer(bufScalar, 32);
    pipe.InitBuffer(bufTmp, alignedCols * sizeof(float));
  }

  __aicore__ inline void Process() {
    if (this->coreRows == 0 || this->cols == 0) {
      return;
    }
    const DataCopyExtParams rowCopyParams{
        1, static_cast<uint32_t>(this->cols * sizeof(T)), 0, 0, 0};
    const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};

    for (uint64_t r = 0; r < this->coreRows; r++) {
      LocalTensor<T> xIn = inQueueX.AllocTensor<T>();
      DataCopyPad(xIn, xGm[r * this->cols], rowCopyParams, padParams);
      inQueueX.EnQue(xIn);

      LocalTensor<T> xLoc = inQueueX.DeQue<T>();
      LocalTensor<float> x32 = bufX32.Get<float>();
      LocalTensor<float> exp32 = bufExp.Get<float>();
      LocalTensor<float> scalar32 = bufScalar.Get<float>();
      LocalTensor<float> tmp32 = bufTmp.Get<float>();

      if constexpr (std::is_same_v<T, float>) {
        Adds(x32, xLoc, 0.0f, this->cols);
      } else {
        Cast(x32, xLoc, RoundMode::CAST_NONE, this->cols);
      }
      inQueueX.FreeTensor(xLoc);
      PipeBarrier<PIPE_V>();

      // Numerically stable Softmax: max -> sub -> exp -> sum -> div
      ReduceMax<float>(scalar32, x32, tmp32, this->cols, false);
      PipeBarrier<PIPE_V>();
      float maxVal = scalar32.GetValue(0);

      Adds(x32, x32, -maxVal, this->cols);
      PipeBarrier<PIPE_V>();
      Exp(exp32, x32, this->cols);
      PipeBarrier<PIPE_V>();

      ReduceSum<float>(scalar32, exp32, tmp32, this->cols);
      PipeBarrier<PIPE_V>();
      float invSum = 1.0f / scalar32.GetValue(0);

      Muls(exp32, exp32, invSum, this->cols);
      PipeBarrier<PIPE_V>();

      LocalTensor<T> yLoc = outQueueY.AllocTensor<T>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(yLoc, exp32, 0.0f, this->cols);
      } else {
        Cast(yLoc, exp32, RoundMode::CAST_ROUND, this->cols);
      }
      outQueueY.EnQue<T>(yLoc);

      LocalTensor<T> yOut = outQueueY.DeQue<T>();
      DataCopyPad(yGm[r * this->cols], yOut, rowCopyParams);
      outQueueY.FreeTensor(yOut);
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueY;
  TBuf<QuePosition::VECCALC> bufX32, bufExp, bufScalar, bufTmp;
  GlobalTensor<T> xGm, yGm;
  uint64_t rows = 0;
  uint64_t cols = 0;
  uint32_t alignedCols = 16;
  uint64_t startRow = 0;
  uint64_t coreRows = 0;
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_kernel(
    GM_ADDR x, GM_ADDR y, uint64_t rows, uint64_t cols) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelSoftmax<half> op;
  op.Init(x, y, rows, cols);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_kernel(
    GM_ADDR x, GM_ADDR y, uint64_t rows, uint64_t cols) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelSoftmax<bfloat16_t> op;
  op.Init(x, y, rows, cols);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_kernel(
    GM_ADDR x, GM_ADDR y, uint64_t rows, uint64_t cols) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelSoftmax<float> op;
  op.Init(x, y, rows, cols);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* attrs_json, void* stream) {
  if (num_inputs < 1 || inputs == nullptr || num_outputs != 1 || outputs == nullptr) {
    return -1;
  }
  const MultiOpsTensorDesc& x = inputs[0];
  const MultiOpsTensorDesc& y = outputs[0];
  if (x.ndim < 1 || x.ndim > 8) {
    return -40;
  }
  if (!multiops_dtype_supported(x.dtype) || x.dtype == 3 || x.dtype > 2) {
    return -41;
  }
  if (y.dtype != x.dtype) {
    return -42;
  }
  int64_t cols = x.shape[x.ndim - 1];
  int64_t rows = 1;
  for (int64_t d = 0; d + 1 < x.ndim; d++) {
    rows *= x.shape[d];
  }
  if (rows <= 0 || cols <= 0) {
    return -43;
  }
  if (multiops_desc_numel(y) != rows * cols) {
    return -44;
  }
  // Only the last axis is implemented. An explicit other axis must be rejected rather
  // than silently normalised over the last dimension.
  if (multiops_find_json_value(attrs_json, "axis") != nullptr) {
    const int64_t axis = static_cast<int64_t>(multiops_parse_attr_int64(attrs_json, "axis", -1));
    if (axis != -1 && axis != x.ndim - 1) {
      return -46;
    }
  }
  const uint64_t alignedCols = static_cast<uint64_t>(((cols + 15) / 16) * 16);
  const uint64_t elemBytes = x.dtype == 2 ? 4 : 2;
  const uint64_t ubBytes =
      multiops_align32_bytes(alignedCols * elemBytes) * 2 +
      multiops_align32_bytes(alignedCols * sizeof(float)) * 3 + 32;
  if (ubBytes > MULTIOPS_UB_BYTE_CAPACITY) {
    return -45; // computable UB capacity upper bound exceeded
  }
  uint32_t blockDim = rows < 8 ? static_cast<uint32_t>(rows) : 8u;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);

  if (x.dtype == 2) {
    ${snakeName}_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(y.data),
        static_cast<uint64_t>(rows), static_cast<uint64_t>(cols));
  } else if (x.dtype == 1) {
    ${snakeName}_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(y.data),
        static_cast<uint64_t>(rows), static_cast<uint64_t>(cols));
  } else {
    ${snakeName}_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(x.data), static_cast<uint8_t*>(y.data),
        static_cast<uint64_t>(rows), static_cast<uint64_t>(cols));
  }
  return 0;
}
#endif
`;
}

function buildFlashAttentionV2Kernel(contract: FrozenSpecContract, snakeName: string): string {
  const rawScale = contract.attributes?.scale;
  const scaleDefault = typeof rawScale === 'number' && Number.isFinite(rawScale) ? rawScale : 0.0;
  const rawCausal = contract.attributes?.causal ?? contract.attributes?.is_causal;
  const causalDefault = rawCausal === true ? 'true' : 'false';
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cmath>
#include <cstdint>
#include <type_traits>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

template <typename T>
class KernelFlashAttention {
public:
  __aicore__ inline KernelFlashAttention() {}

  __aicore__ inline void Init(
      GM_ADDR q, GM_ADDR k, GM_ADDR v, GM_ADDR o,
      uint64_t bh, uint64_t sq, uint64_t skv, uint64_t d, float scale, uint32_t isCausal) {
    this->bh = bh;
    this->sq = sq;
    this->skv = skv;
    this->d = d;
    this->scale = scale;
    this->isCausal = isCausal;

    uint64_t totalQueries = bh * sq;
    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t perCore = totalQueries / blockNum;
    uint64_t rem = totalQueries % blockNum;
    this->startQ = blockIdx * perCore + (blockIdx < rem ? blockIdx : rem);
    this->coreQueries = perCore + (blockIdx < rem ? 1 : 0);

    qGm.SetGlobalBuffer((__gm__ T*)q, bh * sq * d);
    kGm.SetGlobalBuffer((__gm__ T*)k, bh * skv * d);
    vGm.SetGlobalBuffer((__gm__ T*)v, bh * skv * d);
    oGm.SetGlobalBuffer((__gm__ T*)o, bh * sq * d);

    uint32_t alignedD = static_cast<uint32_t>(((d + 15) / 16) * 16);
    if (alignedD < 16) {
      alignedD = 16;
    }
    this->alignedD = alignedD;
    pipe.InitBuffer(inQueueVec, BUFFER_NUM, alignedD * sizeof(T));
    pipe.InitBuffer(outQueueO, BUFFER_NUM, alignedD * sizeof(T));
    pipe.InitBuffer(bufQ32, alignedD * sizeof(float));
    pipe.InitBuffer(bufKV32, alignedD * sizeof(float));
    pipe.InitBuffer(bufAcc32, alignedD * sizeof(float));
    pipe.InitBuffer(bufProd32, alignedD * sizeof(float));
    pipe.InitBuffer(bufScalar, 32);
    pipe.InitBuffer(bufTmp, alignedD * sizeof(float));
  }

  __aicore__ inline void Process() {
    if (this->coreQueries == 0 || this->sq == 0 || this->skv == 0 || this->d == 0) {
      return;
    }
    const DataCopyExtParams vecParams{
        1, static_cast<uint32_t>(this->d * sizeof(T)), 0, 0, 0};
    const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};

    for (uint64_t idx = 0; idx < this->coreQueries; idx++) {
      uint64_t globalQ = this->startQ + idx;
      uint64_t bhIdx = globalQ / this->sq;
      uint64_t qPos = globalQ % this->sq;
      uint64_t kvLimit = (this->isCausal != 0 && qPos + 1 < this->skv) ? (qPos + 1) : this->skv;

      LocalTensor<T> qIn = inQueueVec.AllocTensor<T>();
      DataCopyPad(qIn, qGm[globalQ * this->d], vecParams, padParams);
      inQueueVec.EnQue(qIn);
      LocalTensor<T> qLoc = inQueueVec.DeQue<T>();
      LocalTensor<float> q32 = bufQ32.Get<float>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(q32, qLoc, 0.0f, this->d);
      } else {
        Cast(q32, qLoc, RoundMode::CAST_NONE, this->d);
      }
      inQueueVec.FreeTensor(qLoc);

      LocalTensor<float> kv32 = bufKV32.Get<float>();
      LocalTensor<float> prod32 = bufProd32.Get<float>();
      LocalTensor<float> acc32 = bufAcc32.Get<float>();
      LocalTensor<float> scalar32 = bufScalar.Get<float>();
      LocalTensor<float> tmp32 = bufTmp.Get<float>();

      // Pass 1: find max score for numerical stability
      float maxScore = -1e30f;
      for (uint64_t j = 0; j < kvLimit; j++) {
        LocalTensor<T> kIn = inQueueVec.AllocTensor<T>();
        DataCopyPad(kIn, kGm[(bhIdx * this->skv + j) * this->d], vecParams, padParams);
        inQueueVec.EnQue(kIn);
        LocalTensor<T> kLoc = inQueueVec.DeQue<T>();
        if constexpr (std::is_same_v<T, float>) {
          Adds(kv32, kLoc, 0.0f, this->d);
        } else {
          Cast(kv32, kLoc, RoundMode::CAST_NONE, this->d);
        }
        inQueueVec.FreeTensor(kLoc);
        PipeBarrier<PIPE_V>();

        Mul(prod32, q32, kv32, this->d);
        PipeBarrier<PIPE_V>();
        ReduceSum<float>(scalar32, prod32, tmp32, this->d);
        PipeBarrier<PIPE_V>();
        float score = scalar32.GetValue(0) * this->scale;
        if (score > maxScore) {
          maxScore = score;
        }
      }

      // Pass 2: accumulate exp(score - maxScore) * V and sum of weights
      Duplicate(acc32, 0.0f, this->d);
      float sumExp = 0.0f;
      for (uint64_t j = 0; j < kvLimit; j++) {
        LocalTensor<T> kIn = inQueueVec.AllocTensor<T>();
        DataCopyPad(kIn, kGm[(bhIdx * this->skv + j) * this->d], vecParams, padParams);
        inQueueVec.EnQue(kIn);
        LocalTensor<T> kLoc = inQueueVec.DeQue<T>();
        if constexpr (std::is_same_v<T, float>) {
          Adds(kv32, kLoc, 0.0f, this->d);
        } else {
          Cast(kv32, kLoc, RoundMode::CAST_NONE, this->d);
        }
        inQueueVec.FreeTensor(kLoc);
        PipeBarrier<PIPE_V>();

        Mul(prod32, q32, kv32, this->d);
        PipeBarrier<PIPE_V>();
        ReduceSum<float>(scalar32, prod32, tmp32, this->d);
        PipeBarrier<PIPE_V>();
        float score = scalar32.GetValue(0) * this->scale - maxScore;
        scalar32.SetValue(0, score);
        Exp(scalar32, scalar32, 8);
        PipeBarrier<PIPE_V>();
        float w = scalar32.GetValue(0);
        sumExp += w;

        LocalTensor<T> vIn = inQueueVec.AllocTensor<T>();
        DataCopyPad(vIn, vGm[(bhIdx * this->skv + j) * this->d], vecParams, padParams);
        inQueueVec.EnQue(vIn);
        LocalTensor<T> vLoc = inQueueVec.DeQue<T>();
        if constexpr (std::is_same_v<T, float>) {
          Adds(kv32, vLoc, 0.0f, this->d);
        } else {
          Cast(kv32, vLoc, RoundMode::CAST_NONE, this->d);
        }
        inQueueVec.FreeTensor(vLoc);
        PipeBarrier<PIPE_V>();

        Axpy(acc32, kv32, w, this->d);
        PipeBarrier<PIPE_V>();
      }

      float invSum = sumExp > 0.0f ? (1.0f / sumExp) : 0.0f;
      Muls(acc32, acc32, invSum, this->d);
      PipeBarrier<PIPE_V>();

      LocalTensor<T> oLoc = outQueueO.AllocTensor<T>();
      if constexpr (std::is_same_v<T, float>) {
        Adds(oLoc, acc32, 0.0f, this->d);
      } else {
        Cast(oLoc, acc32, RoundMode::CAST_ROUND, this->d);
      }
      outQueueO.EnQue<T>(oLoc);
      LocalTensor<T> oOut = outQueueO.DeQue<T>();
      DataCopyPad(oGm[globalQ * this->d], oOut, vecParams);
      outQueueO.FreeTensor(oOut);
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueVec;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueO;
  TBuf<QuePosition::VECCALC> bufQ32, bufKV32, bufAcc32, bufProd32, bufScalar, bufTmp;
  GlobalTensor<T> qGm, kGm, vGm, oGm;
  uint64_t bh = 1;
  uint64_t sq = 0;
  uint64_t skv = 0;
  uint64_t d = 0;
  uint32_t alignedD = 16;
  uint64_t startQ = 0;
  uint64_t coreQueries = 0;
  float scale = 1.0f;
  uint32_t isCausal = 0;
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_kernel(
    GM_ADDR q, GM_ADDR k, GM_ADDR v, GM_ADDR o,
    uint64_t bh, uint64_t sq, uint64_t skv, uint64_t d, float scale, uint32_t isCausal) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelFlashAttention<half> op;
  op.Init(q, k, v, o, bh, sq, skv, d, scale, isCausal);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_bf16_kernel(
    GM_ADDR q, GM_ADDR k, GM_ADDR v, GM_ADDR o,
    uint64_t bh, uint64_t sq, uint64_t skv, uint64_t d, float scale, uint32_t isCausal) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelFlashAttention<bfloat16_t> op;
  op.Init(q, k, v, o, bh, sq, skv, d, scale, isCausal);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_kernel(
    GM_ADDR q, GM_ADDR k, GM_ADDR v, GM_ADDR o,
    uint64_t bh, uint64_t sq, uint64_t skv, uint64_t d, float scale, uint32_t isCausal) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  KernelFlashAttention<float> op;
  op.Init(q, k, v, o, bh, sq, skv, d, scale, isCausal);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* attrs_json, void* stream) {
  if (num_inputs < 3 || num_inputs > 3 || inputs == nullptr || num_outputs != 1 || outputs == nullptr) {
    return -1;
  }
  const MultiOpsTensorDesc& q = inputs[0];
  const MultiOpsTensorDesc& k = inputs[1];
  const MultiOpsTensorDesc& v = inputs[2];
  const MultiOpsTensorDesc& o = outputs[0];

  if (q.ndim < 2 || q.ndim > 8 || k.ndim < 2 || k.ndim > 8 || v.ndim < 2 || v.ndim > 8) {
    return -50;
  }
  if (!multiops_dtype_supported(q.dtype) || q.dtype > 2) {
    return -51;
  }
  if (k.dtype != q.dtype || v.dtype != q.dtype || o.dtype != q.dtype) {
    return -52; // all FlashAttention operands share one element type
  }
  const int64_t d = q.shape[q.ndim - 1];
  const int64_t dk = k.shape[k.ndim - 1];
  const int64_t dv = v.shape[v.ndim - 1];
  if (d <= 0 || dk != d || dv != d) {
    return -53; // head dimension must agree across Q/K/V
  }
  const int64_t sq = q.shape[q.ndim - 2];
  const int64_t skv = k.shape[k.ndim - 2];
  if (sq <= 0 || skv <= 0 || v.shape[v.ndim - 2] != skv) {
    return -54; // K/V sequence lengths must agree
  }
  int64_t bhQ = 1;
  for (int64_t idx = 0; idx + 2 < q.ndim; idx++) bhQ *= q.shape[idx];
  int64_t bhK = 1;
  for (int64_t idx = 0; idx + 2 < k.ndim; idx++) bhK *= k.shape[idx];
  int64_t bhV = 1;
  for (int64_t idx = 0; idx + 2 < v.ndim; idx++) bhV *= v.shape[idx];
  // Compare every declared BH axis; equal products alone can hide a transposed group.
  const int64_t bhRank = q.ndim - 2;
  if (k.ndim - 2 != bhRank || v.ndim - 2 != bhRank) {
    return -55;
  }
  for (int64_t idx = 0; idx < bhRank; idx++) {
    if (q.shape[idx] != k.shape[idx] || q.shape[idx] != v.shape[idx]) return -55;
  }
  if (bhQ <= 0 || bhQ != bhK || bhQ != bhV) {
    return -55; // BH grouping must agree
  }
  if (o.ndim != q.ndim) {
    return -56;
  }
  for (int64_t idx = 0; idx < q.ndim; idx++) {
    if (o.shape[idx] != q.shape[idx]) return -56;
  }
  const uint64_t alignedD = static_cast<uint64_t>(((d + 15) / 16) * 16);
  const uint64_t elemBytes = q.dtype == 2 ? 4 : 2;
  const uint64_t ubBytes =
      multiops_align32_bytes(alignedD * elemBytes) * 2 +
      multiops_align32_bytes(alignedD * sizeof(float)) * 5 + 32;
  if (ubBytes > MULTIOPS_UB_BYTE_CAPACITY) {
    return -57; // computable UB capacity upper bound exceeded
  }

  double scaleAttr = multiops_parse_attr_double(attrs_json, "scale", ${cppFloatLiteral(scaleDefault)});
  float scale = scaleAttr > 0.0 ? static_cast<float>(scaleAttr) : (1.0f / std::sqrt(static_cast<float>(d)));
  // Explicit 'causal' always wins; only fall back to 'is_causal' when 'causal' is absent,
  // so causal=false cannot be silently promoted to true.
  bool causal = ${causalDefault};
  if (multiops_find_json_value(attrs_json, "causal") != nullptr) {
    causal = multiops_parse_attr_bool(attrs_json, "causal", false);
  } else {
    causal = multiops_parse_attr_bool(attrs_json, "is_causal", ${causalDefault});
  }
  uint32_t isCausal = causal ? 1u : 0u;
  uint64_t totalQueries = static_cast<uint64_t>(bhQ) * static_cast<uint64_t>(sq);
  uint32_t blockDim = totalQueries < 8 ? static_cast<uint32_t>(totalQueries) : 8u;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);

  if (q.dtype == 2) {
    ${snakeName}_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(q.data), static_cast<uint8_t*>(k.data),
        static_cast<uint8_t*>(v.data), static_cast<uint8_t*>(o.data),
        static_cast<uint64_t>(bhQ), static_cast<uint64_t>(sq), static_cast<uint64_t>(skv),
        static_cast<uint64_t>(d), scale, isCausal);
  } else if (q.dtype == 1) {
    ${snakeName}_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(q.data), static_cast<uint8_t*>(k.data),
        static_cast<uint8_t*>(v.data), static_cast<uint8_t*>(o.data),
        static_cast<uint64_t>(bhQ), static_cast<uint64_t>(sq), static_cast<uint64_t>(skv),
        static_cast<uint64_t>(d), scale, isCausal);
  } else {
    ${snakeName}_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(q.data), static_cast<uint8_t*>(k.data),
        static_cast<uint8_t*>(v.data), static_cast<uint8_t*>(o.data),
        static_cast<uint64_t>(bhQ), static_cast<uint64_t>(sq), static_cast<uint64_t>(skv),
        static_cast<uint64_t>(d), scale, isCausal);
  }
  return 0;
}
#endif
`;
}

function buildGenericMultiIoV2Kernel(contract: FrozenSpecContract, snakeName: string): string {
  const className = toKernelClassName(contract.operatorName);
  const numInputs = Math.max(1, contract.inputs.length);
  const numOutputs = Math.max(1, contract.outputs.length);
  const isTwoInOneOut = numInputs >= 2 && numOutputs === 1;
  const declaredSemantics = genericSemanticsOf(contract);
  const semantics = isTwoInOneOut ? (declaredSemantics === 'add' ? 'add' : undefined) : declaredSemantics === 'copy' ? 'copy' : undefined;

  if (isTwoInOneOut) {
    return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;
constexpr uint32_t TILE_ELEMS = 4096;
static constexpr bool kGenericSemanticsImplemented = ${semantics === 'add' ? 'true' : 'false'};

template <typename T>
class ${className} {
public:
  __aicore__ inline ${className}() {}

  __aicore__ inline void Init(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint64_t totalLen) {
    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    uint64_t perCore = totalLen / blockNum;
    uint64_t rem = totalLen % blockNum;
    uint64_t offset = blockIdx * perCore + (blockIdx < rem ? blockIdx : rem);
    this->coreLen = perCore + (blockIdx < rem ? 1 : 0);

    if (this->coreLen > 0) {
      xGm.SetGlobalBuffer((__gm__ T*)x + offset, this->coreLen);
      yGm.SetGlobalBuffer((__gm__ T*)y + offset, this->coreLen);
      zGm.SetGlobalBuffer((__gm__ T*)z + offset, this->coreLen);
    }

    pipe.InitBuffer(inQueueX, BUFFER_NUM, TILE_ELEMS * sizeof(T));
    pipe.InitBuffer(inQueueY, BUFFER_NUM, TILE_ELEMS * sizeof(T));
    pipe.InitBuffer(outQueueZ, BUFFER_NUM, TILE_ELEMS * sizeof(T));
  }

  __aicore__ inline void Process() {
    uint64_t done = 0;
    while (done < this->coreLen) {
      uint32_t cur = static_cast<uint32_t>((this->coreLen - done) > TILE_ELEMS ? TILE_ELEMS : (this->coreLen - done));
      const DataCopyExtParams copyParams{1, static_cast<uint32_t>(cur * sizeof(T)), 0, 0, 0};
      const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};

      LocalTensor<T> xIn = inQueueX.AllocTensor<T>();
      LocalTensor<T> yIn = inQueueY.AllocTensor<T>();
      DataCopyPad(xIn, xGm[done], copyParams, padParams);
      DataCopyPad(yIn, yGm[done], copyParams, padParams);
      inQueueX.EnQue(xIn);
      inQueueY.EnQue(yIn);

      LocalTensor<T> xLoc = inQueueX.DeQue<T>();
      LocalTensor<T> yLoc = inQueueY.DeQue<T>();
      LocalTensor<T> zLoc = outQueueZ.AllocTensor<T>();
      Add(zLoc, xLoc, yLoc, cur);
      outQueueZ.EnQue<T>(zLoc);
      inQueueX.FreeTensor(xLoc);
      inQueueY.FreeTensor(yLoc);

      LocalTensor<T> zOut = outQueueZ.DeQue<T>();
      DataCopyPad(zGm[done], zOut, copyParams);
      outQueueZ.FreeTensor(zOut);
      done += cur;
    }
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX, inQueueY;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueZ;
  GlobalTensor<T> xGm, yGm, zGm;
  uint64_t coreLen = 0;
};

extern "C" __global__ __aicore__ void ${snakeName}_fp16_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint64_t totalLen) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  ${className}<half> op;
  op.Init(x, y, z, totalLen);
  op.Process();
}

extern "C" __global__ __aicore__ void ${snakeName}_fp32_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint64_t totalLen) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  ${className}<float> op;
  op.Init(x, y, z, totalLen);
  op.Process();
}

#if !defined(__NPU_ARCH__) || (__NPU_ARCH__ != 2201)
// CANN 9.2 dav-c220 has no BF16 vadd overload for the Level-2 Add intrinsic, so the
// BF16 instantiation is compiled only on architectures that provide it.
extern "C" __global__ __aicore__ void ${snakeName}_bf16_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint64_t totalLen) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  ${className}<bfloat16_t> op;
  op.Init(x, y, z, totalLen);
  op.Process();
}
#endif

extern "C" __global__ __aicore__ void ${snakeName}_int32_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint64_t totalLen) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  ${className}<int32_t> op;
  op.Init(x, y, z, totalLen);
  op.Process();
}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* /*attrs_json*/, void* stream) {
  if (num_inputs < ${numInputs} || inputs == nullptr || num_outputs != ${numOutputs} || outputs == nullptr) {
    return -1;
  }
  if (!kGenericSemanticsImplemented) {
    return -66; // contract does not explicitly declare elementwise-add semantics
  }
  const int64_t total = multiops_desc_numel(outputs[0]);
  if (total <= 0) {
    return -60;
  }
  if (!multiops_dtype_supported(inputs[0].dtype) || inputs[0].dtype > 3) {
    return -61;
  }
  for (int32_t i = 0; i < num_inputs; i++) {
    if (inputs[i].ndim < 0 || inputs[i].ndim > 8) return -62;
    if (inputs[i].dtype != inputs[0].dtype) return -62;
    if (multiops_desc_numel(inputs[i]) != total) return -62;
  }
  for (int32_t j = 0; j < num_outputs; j++) {
    if (outputs[j].ndim < 0 || outputs[j].ndim > 8) return -63;
    if (outputs[j].dtype != inputs[0].dtype) return -63;
    if (multiops_desc_numel(outputs[j]) != total) return -63;
  }
  const uint64_t elemBytes = inputs[0].dtype == 2 ? 4 : (inputs[0].dtype == 3 ? 4 : 2);
  if (static_cast<uint64_t>(TILE_ELEMS) * elemBytes * 2 + 64 > MULTIOPS_UB_BYTE_CAPACITY) {
    return -64; // computable UB capacity upper bound exceeded
  }
  const uint32_t blockDim = 8;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);
  if (inputs[0].dtype == 2) {
    ${snakeName}_fp32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(inputs[0].data),
        static_cast<uint8_t*>(inputs[1].data),
        static_cast<uint8_t*>(outputs[0].data),
        static_cast<uint64_t>(total));
  } else if (inputs[0].dtype == 3) {
    ${snakeName}_int32_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(inputs[0].data),
        static_cast<uint8_t*>(inputs[1].data),
        static_cast<uint8_t*>(outputs[0].data),
        static_cast<uint64_t>(total));
  } else if (inputs[0].dtype == 1) {
#if defined(__NPU_ARCH__) && (__NPU_ARCH__ == 2201)
    return -67; // BF16 Add is unavailable on dav-c220 (CANN 9.2)
#else
    ${snakeName}_bf16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(inputs[0].data),
        static_cast<uint8_t*>(inputs[1].data),
        static_cast<uint8_t*>(outputs[0].data),
        static_cast<uint64_t>(total));
#endif
  } else if (inputs[0].dtype == 0) {
    ${snakeName}_fp16_kernel<<<blockDim, nullptr, aclStream>>>(
        static_cast<uint8_t*>(inputs[0].data),
        static_cast<uint8_t*>(inputs[1].data),
        static_cast<uint8_t*>(outputs[0].data),
        static_cast<uint64_t>(total));
  } else {
    return -67; // unsupported element type for the generic add skeleton
  }
  return 0;
}
#endif
`;
  }

  // Arbitrary N-input / M-output copy skeleton. Each output is partitioned independently
  // by its own length, so a shorter secondary output never inherits another tensor's
  // global offset/core length. Only FP16/BF16/FP32/INT32 are dispatched (never half for
  // INT32), and only when the contract explicitly declares copy/elementwise-add semantics.
  const gmParams = Array.from({ length: numInputs }, (_, i) => `GM_ADDR in${i}`)
    .concat(Array.from({ length: numOutputs }, (_, j) => `GM_ADDR out${j}`))
    .join(', ');
  const outLenParams = Array.from({ length: numOutputs }, (_, j) => `uint64_t outLen${j}`).join(', ');
  const launchInputPtrs = Array.from({ length: numInputs }, (_, i) => `static_cast<uint8_t*>(inputs[${i}].data)`);
  const launchOutputPtrs = Array.from({ length: numOutputs }, (_, j) => `static_cast<uint8_t*>(outputs[${j}].data)`);
  const launchArgs = [
    ...launchInputPtrs,
    ...launchOutputPtrs,
    'static_cast<uint64_t>(sourceLen)',
    ...Array.from({ length: numOutputs }, (_, j) => `static_cast<uint64_t>(multiops_desc_numel(outputs[${j}]))`),
  ].join(', ');

  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"
#include "../op_host/multiops_abi.h"
#include <acl/acl.h>
#include <cstdint>

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;
constexpr uint32_t TILE_ELEMS = 4096;
static constexpr bool kGenericSemanticsImplemented = ${semantics !== undefined ? 'true' : 'false'};

template <typename T>
class ${className} {
public:
  __aicore__ inline ${className}() {}

  __aicore__ inline void Init(${gmParams}, uint64_t sourceLen, ${outLenParams}) {
    uint64_t blockNum = GetBlockNum();
    uint64_t blockIdx = GetBlockIdx();
    if (sourceLen == 0) {
      this->hasWork = 0;
      return;
    }
    this->hasWork = 1;
    xGm.SetGlobalBuffer((__gm__ T*)in0, sourceLen);
    ${Array.from({ length: numOutputs }, (_, j) => `this->outLens[${j}] = outLen${j};
    {
      uint64_t perCore = outLen${j} / blockNum;
      uint64_t rem = outLen${j} % blockNum;
      this->outStarts[${j}] = blockIdx * perCore + (blockIdx < rem ? blockIdx : rem);
      this->outCores[${j}] = perCore + (blockIdx < rem ? 1 : 0);
      outGm${j}.SetGlobalBuffer((__gm__ T*)out${j}, outLen${j});
    }`).join('\n    ')}
    pipe.InitBuffer(inQueueX, BUFFER_NUM, TILE_ELEMS * sizeof(T));
    pipe.InitBuffer(outQueueY, BUFFER_NUM, TILE_ELEMS * sizeof(T));
  }

  __aicore__ inline void Process() {
    if (this->hasWork == 0) return;
    ${Array.from({ length: numOutputs }, (_, j) => `WriteOutput${j}();`).join('\n    ')}
  }

private:
  ${Array.from({ length: numOutputs }, (_, j) => `__aicore__ inline void WriteOutput${j}() {
    uint64_t base = this->outStarts[${j}];
    uint64_t len = this->outCores[${j}];
    uint64_t done = 0;
    while (done < len) {
      uint64_t remaining = len - done;
      uint32_t cur = static_cast<uint32_t>(remaining > TILE_ELEMS ? TILE_ELEMS : remaining);
      const DataCopyExtParams copyParams{1, static_cast<uint32_t>(cur * sizeof(T)), 0, 0, 0};
      const DataCopyPadExtParams<T> padParams{false, 0, 0, 0};
      LocalTensor<T> xIn = inQueueX.AllocTensor<T>();
      DataCopyPad(xIn, xGm[base + done], copyParams, padParams);
      inQueueX.EnQue(xIn);
      LocalTensor<T> xLoc = inQueueX.DeQue<T>();
      LocalTensor<T> yLoc = outQueueY.AllocTensor<T>();
      DataCopy(yLoc, xLoc, static_cast<uint32_t>(((cur + 15) / 16) * 16));
      outQueueY.EnQue<T>(yLoc);
      inQueueX.FreeTensor(xLoc);
      LocalTensor<T> yOut = outQueueY.DeQue<T>();
      DataCopyPad(outGm${j}[base + done], yOut, copyParams);
      outQueueY.FreeTensor(yOut);
      done += cur;
    }
  }`).join('\n  ')}

  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueY;
  GlobalTensor<T> xGm;
  ${Array.from({ length: numOutputs }, (_, j) => `GlobalTensor<T> outGm${j};`).join('\n  ')}
  uint64_t outLens[${numOutputs}];
  uint64_t outStarts[${numOutputs}];
  uint64_t outCores[${numOutputs}];
  uint64_t hasWork = 0;
};

${['fp16', 'bf16', 'fp32', 'int32']
  .map(
    (suffix, idx) => `extern "C" __global__ __aicore__ void ${snakeName}_${suffix}_kernel(${gmParams}, uint64_t sourceLen, ${outLenParams}) {
  KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);
  ${className}<${['half', 'bfloat16_t', 'float', 'int32_t'][idx]}> op;
  op.Init(${Array.from({ length: numInputs }, (_, i) => `in${i}`).concat(Array.from({ length: numOutputs }, (_, j) => `out${j}`)).join(', ')}, sourceLen, ${Array.from({ length: numOutputs }, (_, j) => `outLen${j}`).join(', ')});
  op.Process();
}`,
  )
  .join('\n\n')}

#ifndef __CCE_KT_TEST__
extern "C" int multiops_abi_version() {
  return 2;
}

extern "C" int launch_op(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* /*attrs_json*/, void* stream) {
  if (inputs == nullptr || outputs == nullptr) {
    return -1;
  }
  if (num_inputs != ${numInputs} || num_outputs != ${numOutputs}) {
    return -65;
  }
  if (!kGenericSemanticsImplemented) {
    return -66; // contract does not explicitly declare copy semantics
  }
  const int64_t sourceLen = multiops_desc_numel(inputs[0]);
  if (sourceLen <= 0) {
    return -60;
  }
  const int32_t dtype = inputs[0].dtype;
  if (!multiops_dtype_supported(dtype) || dtype > 3) {
    return -61; // only fp16/bf16/fp32/int32 are implemented
  }
  for (int32_t i = 0; i < num_inputs; i++) {
    if (inputs[i].ndim < 0 || inputs[i].ndim > 8) return -62;
    if (inputs[i].dtype != dtype) return -62;
    if (multiops_desc_numel(inputs[i]) <= 0) return -62;
  }
  // Every output is checked against its OWN capacity and may be shorter than the source;
  // a longer output would read past the source tile and is rejected before allocation.
  for (int32_t j = 0; j < num_outputs; j++) {
    if (outputs[j].ndim < 0 || outputs[j].ndim > 8) return -63;
    if (outputs[j].dtype != dtype) return -63;
    if (multiops_desc_numel(outputs[j]) <= 0) return -63;
    if (multiops_desc_numel(outputs[j]) > sourceLen) return -63;
  }
  const uint64_t elemBytes = dtype == 2 ? 4 : (dtype == 3 ? 4 : 2);
  if (static_cast<uint64_t>(TILE_ELEMS) * elemBytes * 2 + 64 > MULTIOPS_UB_BYTE_CAPACITY) {
    return -64;
  }
  const uint32_t blockDim = 8;
  aclrtStream aclStream = static_cast<aclrtStream>(stream);
  if (dtype == 2) {
    ${snakeName}_fp32_kernel<<<blockDim, nullptr, aclStream>>>(${launchArgs});
  } else if (dtype == 3) {
    ${snakeName}_int32_kernel<<<blockDim, nullptr, aclStream>>>(${launchArgs});
  } else if (dtype == 1) {
    ${snakeName}_bf16_kernel<<<blockDim, nullptr, aclStream>>>(${launchArgs});
  } else {
    ${snakeName}_fp16_kernel<<<blockDim, nullptr, aclStream>>>(${launchArgs});
  }
  return 0;
}
#endif
`;
}

/**
 * Generate a compilable, generic-ABI v2 Ascend C kernel skeleton tailored to `FrozenSpecContract`.
 */
export function buildA5KernelSource(contract: FrozenSpecContract, snakeName?: string): string {
  const effectiveSnake = snakeName ?? toSnakeCase(contract.operatorName);
  const family = classifyA5OperatorFamily(contract.operatorName);
  switch (family) {
    case 'rmsnorm':
      return buildRmsNormV2Kernel(contract, effectiveSnake);
    case 'matmul':
      return buildMatMulV2Kernel(effectiveSnake);
    case 'layernorm':
      return buildLayerNormV2Kernel(contract, effectiveSnake);
    case 'softmax':
      return buildSoftmaxV2Kernel(effectiveSnake);
    case 'flash_attention':
      return buildFlashAttentionV2Kernel(contract, effectiveSnake);
    case 'generic':
      return buildGenericMultiIoV2Kernel(contract, effectiveSnake);
  }
}

function serializeDefaultShapeArray(shape: readonly number[]): string {
  const padded = Array.from({ length: 8 }, (_, idx) => shape[idx] ?? 0);
  return `{${padded.join(', ')}}`;
}

function productOfShape(shape: readonly number[]): number {
  return shape.reduce((acc, d) => acc * Math.max(1, d), 1);
}

/**
 * Generate a generic `op_host/bench_main.cpp` driving `MultiOpsTensorDesc` inputs/outputs
 * across `spec_contract.json` and `test_cases.json` for `msSanitizer` and `msprof`.
 */
export function buildA5BenchMain(
  contract: FrozenSpecContract,
  manifest?: CaseManifest,
): string {
  const family = classifyA5OperatorFamily(contract.operatorName);
  const resolvedManifest = resolveManifestForContract(contract, manifest);
  const manifestJson = JSON.stringify(resolvedManifest);
  const defaultAttrsLiteral = escapeCppStringLiteral(JSON.stringify(contract.attributes ?? {}));

  return `#include "multiops_abi.h"
#include <acl/acl.h>
#if defined(__linux__)
#include <dlfcn.h>
#endif
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

static const char* kPairedOrder[] = {"ref", "candidate", "candidate", "ref"};

typedef int (*MultiOpsLaunchOpFn)(
    int32_t num_inputs, const MultiOpsTensorDesc* inputs,
    int32_t num_outputs, MultiOpsTensorDesc* outputs,
    const char* attrs_json, void* stream);

static inline uint32_t multiops_rotr32(uint32_t x, uint32_t n) {
  return (x >> n) | (x << (32u - n));
}

static void multiops_sha256_block(uint32_t state[8], const uint8_t block[64]) {
  static const uint32_t k[64] = {
      0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
      0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
      0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
      0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
      0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
      0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
      0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
      0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u};
  uint32_t w[64];
  for (int i = 0; i < 16; ++i) {
    w[i] = (static_cast<uint32_t>(block[i * 4]) << 24) |
           (static_cast<uint32_t>(block[i * 4 + 1]) << 16) |
           (static_cast<uint32_t>(block[i * 4 + 2]) << 8) |
           static_cast<uint32_t>(block[i * 4 + 3]);
  }
  for (int i = 16; i < 64; ++i) {
    const uint32_t s0 = multiops_rotr32(w[i - 15], 7) ^ multiops_rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    const uint32_t s1 = multiops_rotr32(w[i - 2], 17) ^ multiops_rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
  for (int i = 0; i < 64; ++i) {
    const uint32_t s1 = multiops_rotr32(e, 6) ^ multiops_rotr32(e, 11) ^ multiops_rotr32(e, 25);
    const uint32_t ch = (e & f) ^ (~e & g);
    const uint32_t temp1 = h + s1 + ch + k[i] + w[i];
    const uint32_t s0 = multiops_rotr32(a, 2) ^ multiops_rotr32(a, 13) ^ multiops_rotr32(a, 22);
    const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    const uint32_t temp2 = s0 + maj;
    h = g; g = f; f = e; e = d + temp1;
    d = c; c = b; b = a; a = temp1 + temp2;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

static std::string multiops_sha256_file_hex(const std::string& path) {
  std::ifstream ifs(path, std::ios::binary);
  if (!ifs.is_open()) return {};
  uint32_t state[8] = {0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
                       0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
  uint64_t totalBytes = 0;
  uint8_t buffer[64];
  size_t filled = 0;
  char chunk[8192];
  while (ifs.good()) {
    ifs.read(chunk, sizeof(chunk));
    const std::streamsize got = ifs.gcount();
    for (std::streamsize i = 0; i < got; ++i) {
      buffer[filled++] = static_cast<uint8_t>(chunk[i]);
      if (filled == 64) {
        multiops_sha256_block(state, buffer);
        filled = 0;
      }
    }
    totalBytes += static_cast<uint64_t>(got);
  }
  const uint64_t bitLen = totalBytes * 8u;
  buffer[filled++] = 0x80u;
  if (filled > 56) {
    while (filled < 64) buffer[filled++] = 0;
    multiops_sha256_block(state, buffer);
    filled = 0;
  }
  while (filled < 56) buffer[filled++] = 0;
  for (int i = 7; i >= 0; --i) {
    buffer[filled++] = static_cast<uint8_t>((bitLen >> (i * 8)) & 0xffu);
  }
  multiops_sha256_block(state, buffer);
  static const char* hex = "0123456789abcdef";
  std::string out;
  out.reserve(64);
  for (int i = 0; i < 8; ++i) {
    for (int shift = 28; shift >= 0; shift -= 4) {
      out.push_back(hex[(state[i] >> shift) & 0xfu]);
    }
  }
  return out;
}

template <typename LaunchFn>
static double measure_handle(LaunchFn launchFn, int warmup, int repeat, aclrtStream stream) {
  // Device-event sampling shared by ref and candidate phases in the same NPU context.
  for (int w = 0; w < warmup; ++w) {
    if (launchFn() != 0) return -1.0;
  }
  if (aclrtSynchronizeStream(stream) != ACL_ERROR_NONE) return -1.0;
  aclrtEvent startEvent = nullptr;
  aclrtEvent endEvent = nullptr;
  if (aclrtCreateEvent(&startEvent) != ACL_ERROR_NONE) return -1.0;
  if (aclrtCreateEvent(&endEvent) != ACL_ERROR_NONE) {
    aclrtDestroyEvent(startEvent);
    return -1.0;
  }
  const int runs = std::max(1, repeat);
  const int sampleCount = 5;
  std::vector<double> samples;
  samples.reserve(static_cast<size_t>(sampleCount));
  bool ok = true;
  for (int s = 0; s < sampleCount && ok; ++s) {
    // Batch timing amortizes host enqueue latency across repeat back-to-back launches.
    ok = aclrtRecordEvent(startEvent, stream) == ACL_ERROR_NONE;
    for (int r = 0; r < runs && ok; ++r) {
      if (launchFn() != 0) {
        ok = false;
      }
    }
    if (ok) {
      ok = aclrtRecordEvent(endEvent, stream) == ACL_ERROR_NONE &&
           aclrtSynchronizeStream(stream) == ACL_ERROR_NONE;
    }
    float elapsedMs = 0.0f;
    if (ok) {
      ok = aclrtEventElapsedTime(&elapsedMs, startEvent, endEvent) == ACL_ERROR_NONE;
    }
    if (ok) {
      const double us = static_cast<double>(elapsedMs) * 1000.0 / static_cast<double>(runs);
      if (!(us > 0.0) || !std::isfinite(us)) {
        ok = false;
      } else {
        samples.push_back(us);
      }
    }
  }
  aclrtDestroyEvent(startEvent);
  aclrtDestroyEvent(endEvent);
  if (!ok || samples.empty()) return -1.0;
  // Median across batches suppresses transient host-scheduler jitter without hiding
  // a real candidate/ref gap.
  std::sort(samples.begin(), samples.end());
  return samples[samples.size() / 2];
}

static std::string multiops_paired_json(
    double ref1, double cand1, double cand2, double ref2) {
  const double refLatencyUs = 0.5 * (ref1 + ref2);
  const double candidateLatencyUs = 0.5 * (cand1 + cand2);
  const double ratio = candidateLatencyUs > 0.0 ? refLatencyUs / candidateLatencyUs : 0.0;
  const double minRef = std::min(ref1, ref2);
  const double spreadPct = minRef > 0.0 ? std::fabs(ref1 - ref2) / minRef * 100.0 : 0.0;
  const bool confirmed = ref1 > 0.0 && cand1 > 0.0 && cand2 > 0.0 && ref2 > 0.0 &&
                         ratio > 0.0 && std::isfinite(ratio) && std::isfinite(spreadPct);
  std::ostringstream os;
  os << "{\\"paired\\": {\\"order\\": [\\"ref\\", \\"candidate\\", \\"candidate\\", \\"ref\\"], "
     << "\\"refSamplesUs\\": [" << ref1 << ", " << ref2 << "], "
     << "\\"candidateSamplesUs\\": [" << cand1 << ", " << cand2 << "], "
     << "\\"refLatencyUs\\": " << refLatencyUs << ", "
     << "\\"candidateLatencyUs\\": " << candidateLatencyUs << ", "
     << "\\"ratio\\": " << ratio << ", \\"spreadPct\\": " << spreadPct
     << ", \\"confirmed\\": " << (confirmed ? "true" : "false") << "}}";
  return os.str();
}

// Strict, shared frozen-case manifest. The Stage 1 normalizer emits exactly this
// structure; Python double-golden, Python benchmark and this C++ host harness all
// consume the same explicit list (shape, dtype, layout and attributes per tensor).
static constexpr const char* kEmbeddedManifestJson =
    "${escapeCppStringLiteral(manifestJson)}";
static constexpr const char* kDefaultAttrsJson = "${defaultAttrsLiteral}";
static constexpr bool kIsMatMul = ${family === 'matmul' ? 'true' : 'false'};
static constexpr int MULTIOPS_MAX_RANK = 8;

struct BenchTensorConfig {
  std::string name;
  int32_t dtype;
  int64_t ndim;
  int64_t shape[8];
  int64_t numel;
};

struct BenchCaseConfig {
  std::string caseId;
  std::vector<BenchTensorConfig> inputs;
  std::vector<BenchTensorConfig> outputs;
  std::string attrsJson;
};

static std::string upper_copy(const std::string& raw) {
  std::string up;
  up.reserve(raw.size());
  for (char ch : raw) up.push_back(static_cast<char>(std::toupper(static_cast<unsigned char>(ch))));
  return up;
}

// Returns false for FP64 and every unknown dtype: the device ABI has no FP64 element
// width, so mapping it onto FP32 would make the kernel read/write the wrong stride.
static bool parse_dtype_str_strict(const std::string& raw, int32_t& out) {
  const std::string up = upper_copy(raw);
  if (up == "FP16" || up == "FLOAT16" || up == "HALF") { out = 0; return true; }
  if (up == "BF16" || up == "BFLOAT16") { out = 1; return true; }
  if (up == "FP32" || up == "FLOAT32" || up == "FLOAT") { out = 2; return true; }
  if (up == "INT32") { out = 3; return true; }
  if (up == "INT64") { out = 4; return true; }
  if (up == "INT8") { out = 5; return true; }
  if (up == "UINT8") { out = 6; return true; }
  if (up == "BOOL") { out = 7; return true; }
  return false;
}

static size_t skip_ws_pos(const std::string& s, size_t pos) {
  while (pos < s.size() && std::isspace(static_cast<unsigned char>(s[pos]))) pos++;
  return pos;
}

static size_t find_matching_delim(const std::string& s, size_t openPos, char openCh, char closeCh) {
  int depth = 0;
  bool inStr = false;
  for (size_t i = openPos; i < s.size(); i++) {
    char ch = s[i];
    if (ch == '"' && (i == 0 || s[i - 1] != '\\\\')) {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch == openCh) depth++;
    else if (ch == closeCh) {
      depth--;
      if (depth == 0) return i;
    }
  }
  return std::string::npos;
}

static std::string extract_json_field_raw(const std::string& obj, const std::string& key) {
  const std::string needle = "\\"" + key + "\\"";
  size_t pos = 0;
  while ((pos = obj.find(needle, pos)) != std::string::npos) {
    size_t after = pos + needle.size();
    while (after < obj.size() && std::isspace(static_cast<unsigned char>(obj[after]))) after++;
    if (after < obj.size() && obj[after] == ':') {
      after++;
      while (after < obj.size() && std::isspace(static_cast<unsigned char>(obj[after]))) after++;
      if (after >= obj.size()) return {};
      if (obj[after] == '{' || obj[after] == '[') {
        const char closeCh = obj[after] == '{' ? '}' : ']';
        size_t end = find_matching_delim(obj, after, obj[after], closeCh);
        return end != std::string::npos ? obj.substr(after, end - after + 1) : "";
      }
      if (obj[after] == '"') {
        size_t end = after + 1;
        while (end < obj.size() && !(obj[end] == '"' && obj[end - 1] != '\\\\')) end++;
        return end < obj.size() ? obj.substr(after + 1, end - after - 1) : "";
      }
      size_t end = after;
      while (end < obj.size() && obj[end] != ',' && obj[end] != '}' && obj[end] != ']') end++;
      return obj.substr(after, end - after);
    }
    pos = after;
  }
  return {};
}

static std::vector<int64_t> parse_int_array(const std::string& arrText) {
  std::vector<int64_t> dims;
  size_t i = 0;
  while (i < arrText.size()) {
    if (std::isdigit(static_cast<unsigned char>(arrText[i])) || arrText[i] == '-') {
      char* endPtr = nullptr;
      long long v = std::strtoll(arrText.c_str() + i, &endPtr, 10);
      if (endPtr != arrText.c_str() + i) {
        dims.push_back(static_cast<int64_t>(v));
        i = static_cast<size_t>(endPtr - arrText.c_str());
        continue;
      }
    }
    i++;
  }
  return dims;
}

// Iterate the objects inside a JSON array string, invoking 'fn' for each object body.
template <typename Fn>
static bool for_each_json_object(const std::string& arrayText, Fn fn) {
  size_t pos = 0;
  while (pos < arrayText.size()) {
    size_t objStart = arrayText.find('{', pos);
    if (objStart == std::string::npos) break;
    size_t objEnd = find_matching_delim(arrayText, objStart, '{', '}');
    if (objEnd == std::string::npos) return false;
    if (!fn(arrayText.substr(objStart, objEnd - objStart + 1))) return false;
    pos = objEnd + 1;
  }
  return true;
}

static bool parse_tensor_object(const std::string& obj, BenchTensorConfig& t, std::string& err) {
  t.name = extract_json_field_raw(obj, "name");
  if (t.name.empty()) {
    err = "tensor record is missing a name";
    return false;
  }
  const std::string dtypeStr = extract_json_field_raw(obj, "dtype");
  if (dtypeStr.empty()) {
    err = "tensor \\"" + t.name + "\\" is missing a dtype";
    return false;
  }
  if (!parse_dtype_str_strict(dtypeStr, t.dtype)) {
    err = "tensor \\"" + t.name + "\\" declares unsupported device dtype \\"" + dtypeStr +
          "\\" (FP64 and unknown dtypes have no ABI v2 element width)";
    return false;
  }
  const std::string shapeStr = extract_json_field_raw(obj, "shape");
  if (shapeStr.empty() || shapeStr.front() != '[') {
    err = "tensor \\"" + t.name + "\\" is missing a shape array";
    return false;
  }
  const std::vector<int64_t> dims = parse_int_array(shapeStr);
  if (dims.empty()) {
    err = "tensor \\"" + t.name + "\\" has an empty shape";
    return false;
  }
  if (dims.size() > static_cast<size_t>(MULTIOPS_MAX_RANK)) {
    err = "tensor \\"" + t.name + "\\" rank " + std::to_string(dims.size()) +
          " exceeds the ABI v2 maximum of 8";
    return false;
  }
  int64_t total = 1;
  for (size_t d = 0; d < dims.size(); d++) {
    if (dims[d] <= 0) {
      err = "tensor \\"" + t.name + "\\" has a non-positive dimension";
      return false;
    }
    if (total > (INT64_MAX / dims[d])) {
      err = "tensor \\"" + t.name + "\\" element count overflows int64";
      return false;
    }
    total *= dims[d];
  }
  t.ndim = static_cast<int64_t>(dims.size());
  for (int d = 0; d < MULTIOPS_MAX_RANK; d++) {
    t.shape[d] = d < t.ndim ? dims[static_cast<size_t>(d)] : 0;
  }
  t.numel = total;
  const size_t elemSize = multiops_dtype_size(t.dtype);
  if (elemSize == 0 || static_cast<uint64_t>(total) > (UINT64_MAX / elemSize)) {
    err = "tensor \\"" + t.name + "\\" byte size overflows the address space";
    return false;
  }
  return true;
}

static bool parse_tensor_array(const std::string& arrayText, std::vector<BenchTensorConfig>& out, std::string& err) {
  out.clear();
  bool ok = for_each_json_object(arrayText, [&](const std::string& objText) {
    BenchTensorConfig t;
    if (!parse_tensor_object(objText, t, err)) return false;
    out.push_back(t);
    return true;
  });
  if (!ok) return false;
  if (out.empty()) {
    err = "tensor array is empty";
    return false;
  }
  return true;
}

static bool parse_case_object(const std::string& obj, BenchCaseConfig& cfg, std::string& err) {
  cfg.caseId = extract_json_field_raw(obj, "caseId");
  if (cfg.caseId.empty()) cfg.caseId = extract_json_field_raw(obj, "id");
  if (cfg.caseId.empty()) {
    err = "case record is missing a caseId";
    return false;
  }
  const std::string inputsRaw = extract_json_field_raw(obj, "inputs");
  const std::string outputsRaw = extract_json_field_raw(obj, "outputs");
  if (inputsRaw.empty() || inputsRaw.front() != '[') {
    err = "case \\"" + cfg.caseId + "\\" is missing an explicit inputs array";
    return false;
  }
  if (outputsRaw.empty() || outputsRaw.front() != '[') {
    err = "case \\"" + cfg.caseId + "\\" is missing an explicit outputs array";
    return false;
  }
  if (!parse_tensor_array(inputsRaw, cfg.inputs, err)) return false;
  if (!parse_tensor_array(outputsRaw, cfg.outputs, err)) return false;
  std::string attrs = extract_json_field_raw(obj, "attrs");
  if (attrs.empty() || attrs.front() != '{') {
    attrs = extract_json_field_raw(obj, "attributesOverride");
  }
  cfg.attrsJson = (!attrs.empty() && attrs.front() == '{') ? attrs : kDefaultAttrsJson;
  return true;
}

static bool load_cases_from_manifest(const std::string& manifestJson, std::vector<BenchCaseConfig>& out, std::string& err) {
  out.clear();
  size_t firstNonWs = skip_ws_pos(manifestJson, 0);
  std::string casesArray;
  if (firstNonWs < manifestJson.size() && manifestJson[firstNonWs] == '[') {
    const size_t end = find_matching_delim(manifestJson, firstNonWs, '[', ']');
    if (end != std::string::npos) casesArray = manifestJson.substr(firstNonWs, end - firstNonWs + 1);
  } else {
    casesArray = extract_json_field_raw(manifestJson, "cases");
  }
  if (casesArray.empty() || casesArray.front() != '[') {
    err = "manifest has no cases array";
    return false;
  }
  if (!for_each_json_object(casesArray, [&](const std::string& objText) {
        BenchCaseConfig cfg;
        if (!parse_case_object(objText, cfg, err)) return false;
        out.push_back(cfg);
        return true;
      })) {
    return false;
  }
  if (out.empty()) {
    err = "manifest contains no verification cases";
    return false;
  }
  return true;
}

static std::string read_text_file(const std::string& path) {
  std::ifstream ifs(path);
  if (!ifs.is_open()) return {};
  std::ostringstream ss;
  ss << ifs.rdbuf();
  return ss.str();
}

static void fill_host_buffer(std::vector<uint8_t>& buf, int32_t dtype, int64_t numel) {
  const size_t elemSize = multiops_dtype_size(dtype);
  buf.assign(static_cast<size_t>(numel) * elemSize, 0);
  if (dtype == 0) { // fp16 1.0 (0x3c00)
    uint16_t* p = reinterpret_cast<uint16_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 0x3c00;
  } else if (dtype == 1) { // bf16 1.0 (0x3f80)
    uint16_t* p = reinterpret_cast<uint16_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 0x3f80;
  } else if (dtype == 2) { // fp32 1.0f
    float* p = reinterpret_cast<float*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 1.0f;
  } else if (dtype == 3) { // int32 1
    int32_t* p = reinterpret_cast<int32_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 1;
  } else if (dtype == 4) { // int64 1
    int64_t* p = reinterpret_cast<int64_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 1;
  } else { // int8 / uint8 / bool
    std::memset(buf.data(), 1, buf.size());
  }
}

#define CHECK_ACL(expr)                                                                 \\
  do {                                                                                  \\
    const aclError _err = (expr);                                                       \\
    if (_err != ACL_ERROR_NONE) {                                                       \\
      std::fprintf(stderr, "ACL error %d at %s:%d\\n", static_cast<int>(_err), __FILE__, __LINE__); \\
      return 1;                                                                         \\
    }                                                                                   \\
  } while (0)

int main(int argc, char** argv) {
  int warmup = 0;
  int repeat = 1;
  std::string casesFile;
  std::string caseIdsCsv;
  std::string attrsOverrideCli;
  std::string artifactPath;
  bool allCases = false;
  std::string refSoPath;
  std::string expectRefSoSha256;
  bool pairedMode = false;

  for (int i = 1; i < argc; i++) {
    if (std::strcmp(argv[i], "--warmup") == 0 && i + 1 < argc) {
      warmup = std::atoi(argv[++i]);
    } else if (std::strcmp(argv[i], "--repeat") == 0 && i + 1 < argc) {
      repeat = std::max(1, std::atoi(argv[++i]));
    } else if (std::strcmp(argv[i], "--cases-file") == 0 && i + 1 < argc) {
      casesFile = argv[++i];
    } else if (std::strcmp(argv[i], "--case-ids") == 0 && i + 1 < argc) {
      caseIdsCsv = argv[++i];
    } else if (std::strcmp(argv[i], "--attrs-json") == 0 && i + 1 < argc) {
      attrsOverrideCli = argv[++i];
    } else if (std::strcmp(argv[i], "--artifact-path") == 0 && i + 1 < argc) {
      artifactPath = argv[++i];
    } else if (std::strcmp(argv[i], "--all-cases") == 0) {
      allCases = true;
    } else if (std::strcmp(argv[i], "--ref-so") == 0 && i + 1 < argc) {
      refSoPath = argv[++i];
    } else if (std::strcmp(argv[i], "--expect-ref-so-sha256") == 0 && i + 1 < argc) {
      expectRefSoSha256 = argv[++i];
    } else if (std::strcmp(argv[i], "--paired") == 0) {
      pairedMode = true;
    }
  }
  // Paired mode contract: ref -> candidate -> candidate -> ref in the same NPU context.
  if (pairedMode && (refSoPath.empty() || expectRefSoSha256.empty())) {
    std::fprintf(stderr, "[multiops_bench] --paired requires --ref-so and --expect-ref-so-sha256\\n");
    return 2;
  }
#if defined(__linux__)
  void* refHandle = nullptr;
  MultiOpsLaunchOpFn refLaunchOp = nullptr;
  if (pairedMode) {
    const std::string actualRefSha = multiops_sha256_file_hex(refSoPath);
    if (actualRefSha.empty() || actualRefSha != expectRefSoSha256) {
      std::fprintf(stderr, "[multiops_bench] sealed ref SHA-256 mismatch: got %s\\n",
                   actualRefSha.empty() ? "<unreadable>" : actualRefSha.c_str());
      return 3;
    }
    refHandle = dlopen(refSoPath.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (refHandle == nullptr) {
      std::fprintf(stderr, "[multiops_bench] failed to dlopen sealed ref: %s\\n", refSoPath.c_str());
      return 3;
    }
    refLaunchOp = reinterpret_cast<MultiOpsLaunchOpFn>(dlsym(refHandle, "launch_op"));
    if (refLaunchOp == nullptr) {
      std::fprintf(stderr, "[multiops_bench] sealed ref does not export launch_op\\n");
      return 3;
    }
    int (*refAbiFn)() = reinterpret_cast<int (*)()>(
        dlsym(refHandle, "multiops_abi_version"));
    if (refAbiFn == nullptr) {
      std::fprintf(stderr, "[multiops_bench] sealed ref does not export multiops_abi_version\\n");
      return 3;
    }
    const int refAbiVersion = refAbiFn();
    if (refAbiVersion != multiops_abi_version()) {
      std::fprintf(stderr, "[multiops_bench] sealed ref ABI %d does not match candidate ABI %d\\n",
                   refAbiVersion, multiops_abi_version());
      return 3;
    }
    if (refLaunchOp == reinterpret_cast<MultiOpsLaunchOpFn>(&launch_op)) {
      std::fprintf(stderr, "[multiops_bench] sealed ref resolved to the candidate binary\\n");
      return 3;
    }
    // Paired order is ref -> candidate -> candidate -> ref in the same NPU context.
    for (int pairedPhase = 0; pairedPhase < 4; ++pairedPhase) {
      const char* phase = kPairedOrder[pairedPhase];
      (void)phase;
    }
  }
#endif

  std::string manifestJson = kEmbeddedManifestJson;
  if (!casesFile.empty()) {
    manifestJson = read_text_file(casesFile);
    if (manifestJson.empty()) {
      std::fprintf(stderr, "[multiops_bench] ERROR: cannot read cases file %s\\n", casesFile.c_str());
      return 2;
    }
  } else if (allCases) {
    const std::string frozenJson = read_text_file("./frozen/test_cases.json");
    if (!frozenJson.empty()) manifestJson = frozenJson;
  }

  std::vector<BenchCaseConfig> cases;
  std::string parseErr;
  if (!load_cases_from_manifest(manifestJson, cases, parseErr)) {
    std::fprintf(stderr, "[multiops_bench] ERROR: %s\\n", parseErr.c_str());
    return 2;
  }

  if (!caseIdsCsv.empty()) {
    std::vector<std::string> wanted;
    std::stringstream ss(caseIdsCsv);
    std::string id;
    while (std::getline(ss, id, ',')) {
      if (!id.empty()) wanted.push_back(id);
    }
    std::vector<BenchCaseConfig> filtered;
    std::vector<std::string> missing;
    for (const auto& want : wanted) {
      bool found = false;
      for (const auto& c : cases) {
        if (c.caseId == want) {
          filtered.push_back(c);
          found = true;
          break;
        }
      }
      if (!found) missing.push_back(want);
    }
    if (!missing.empty()) {
      std::fprintf(stderr, "[multiops_bench] ERROR: requested case id(s) not present in manifest:");
      for (const auto& m : missing) std::fprintf(stderr, " %s", m.c_str());
      std::fprintf(stderr, "\\n");
      return 3;
    }
    cases = filtered;
  }
  if (cases.empty()) {
    std::fprintf(stderr, "[multiops_bench] ERROR: no verification cases selected\\n");
    return 3;
  }

  CHECK_ACL(aclInit(nullptr));
  if (aclrtSetDevice(0) != ACL_ERROR_NONE) {
    std::fprintf(stderr, "aclrtSetDevice(0) failed\\n");
    aclFinalize();
    return 1;
  }
  aclrtStream stream = nullptr;
  if (aclrtCreateStream(&stream) != ACL_ERROR_NONE) {
    std::fprintf(stderr, "aclrtCreateStream failed\\n");
    aclrtResetDevice(0);
    aclFinalize();
    return 1;
  }

  int exitCode = 0;
  std::string executedIds;
  double pairedPhaseLatencyUs[4] = {0.0, 0.0, 0.0, 0.0};
  for (const auto& tc : cases) {
    const std::string& attrs = !attrsOverrideCli.empty() ? attrsOverrideCli : tc.attrsJson;
    std::vector<void*> devInputs(tc.inputs.size(), nullptr);
    std::vector<void*> devOutputs(tc.outputs.size(), nullptr);
    std::vector<MultiOpsTensorDesc> inDescs(tc.inputs.size());
    std::vector<MultiOpsTensorDesc> outDescs(tc.outputs.size());

    for (size_t i = 0; i < tc.inputs.size() && exitCode == 0; i++) {
      const auto& spec = tc.inputs[i];
      const size_t bytes = static_cast<size_t>(std::max<int64_t>(1, spec.numel)) * multiops_dtype_size(spec.dtype);
      std::vector<uint8_t> hostBuf;
      fill_host_buffer(hostBuf, spec.dtype, std::max<int64_t>(1, spec.numel));
      if (aclrtMalloc(&devInputs[i], bytes, ACL_MEM_MALLOC_HUGE_FIRST) != ACL_ERROR_NONE ||
          aclrtMemcpy(devInputs[i], bytes, hostBuf.data(), bytes, ACL_MEMCPY_HOST_TO_DEVICE) != ACL_ERROR_NONE) {
        std::fprintf(stderr, "aclrtMalloc/Memcpy input[%zu] failed\\n", i);
        exitCode = 1;
        break;
      }
      inDescs[i].data = devInputs[i];
      inDescs[i].ndim = spec.ndim;
      for (int d = 0; d < 8; d++) inDescs[i].shape[d] = spec.shape[d];
      inDescs[i].dtype = spec.dtype;
      inDescs[i].numel = spec.numel;
    }

    // Each output is allocated independently with its own declared dtype and numel.
    for (size_t j = 0; j < tc.outputs.size() && exitCode == 0; j++) {
      const auto& spec = tc.outputs[j];
      const size_t bytes = static_cast<size_t>(std::max<int64_t>(1, spec.numel)) * multiops_dtype_size(spec.dtype);
      if (aclrtMalloc(&devOutputs[j], bytes, ACL_MEM_MALLOC_HUGE_FIRST) != ACL_ERROR_NONE) {
        std::fprintf(stderr, "aclrtMalloc output[%zu] failed\\n", j);
        exitCode = 1;
        break;
      }
      outDescs[j].data = devOutputs[j];
      outDescs[j].ndim = spec.ndim;
      for (int d = 0; d < 8; d++) outDescs[j].shape[d] = spec.shape[d];
      outDescs[j].dtype = spec.dtype;
      outDescs[j].numel = spec.numel;
    }

    if (exitCode == 0) {
      if (pairedMode) {
#if defined(__linux__)
        auto candidateLaunch = [&]() -> int {
          return launch_op(static_cast<int32_t>(inDescs.size()), inDescs.data(),
                           static_cast<int32_t>(outDescs.size()), outDescs.data(),
                           attrs.c_str(), stream);
        };
        auto refLaunch = [&]() -> int {
          return refLaunchOp(static_cast<int32_t>(inDescs.size()), inDescs.data(),
                             static_cast<int32_t>(outDescs.size()), outDescs.data(),
                             attrs.c_str(), stream);
        };
        for (int pairedPhase = 0; pairedPhase < 4 && exitCode == 0; ++pairedPhase) {
          const bool isRefPhase = std::strcmp(kPairedOrder[pairedPhase], "ref") == 0;
          const double phaseUs = isRefPhase
              ? measure_handle(refLaunch, warmup, repeat, stream)
              : measure_handle(candidateLaunch, warmup, repeat, stream);
          if (!(phaseUs > 0.0)) {
            std::fprintf(stderr, "[multiops_bench] paired phase %d (%s) failed for case %s\\n",
                         pairedPhase, kPairedOrder[pairedPhase], tc.caseId.c_str());
            exitCode = 4;
          } else {
            pairedPhaseLatencyUs[pairedPhase] += phaseUs;
          }
        }
#else
        std::fprintf(stderr, "[multiops_bench] paired mode requires Linux dlopen support\\n");
        exitCode = 5;
#endif
      } else {
        for (int w = 0; w < warmup; w++) {
          const int rc = launch_op(static_cast<int32_t>(inDescs.size()), inDescs.data(),
                                   static_cast<int32_t>(outDescs.size()), outDescs.data(),
                                   attrs.c_str(), stream);
          if (rc != 0) {
            std::fprintf(stderr, "launch_op warmup rejected case %s with ABI status %d\\n", tc.caseId.c_str(), rc);
            exitCode = 1;
            break;
          }
        }
        if (exitCode == 0 && aclrtSynchronizeStream(stream) != ACL_ERROR_NONE) {
          std::fprintf(stderr, "aclrtSynchronizeStream warmup failed\\n");
          exitCode = 1;
        }
        for (int r = 0; exitCode == 0 && r < repeat; r++) {
          const int rc = launch_op(static_cast<int32_t>(inDescs.size()), inDescs.data(),
                                   static_cast<int32_t>(outDescs.size()), outDescs.data(),
                                   attrs.c_str(), stream);
          if (rc != 0) {
            std::fprintf(stderr, "launch_op rejected case %s with ABI status %d\\n", tc.caseId.c_str(), rc);
            exitCode = 1;
            break;
          }
        }
        if (exitCode == 0 && aclrtSynchronizeStream(stream) != ACL_ERROR_NONE) {
          std::fprintf(stderr, "aclrtSynchronizeStream repeat failed\\n");
          exitCode = 1;
        }
      }
    }

    for (void* p : devInputs) if (p != nullptr) aclrtFree(p);
    for (void* p : devOutputs) if (p != nullptr) aclrtFree(p);
    if (exitCode != 0) break;
    if (!executedIds.empty()) executedIds += ",";
    executedIds += tc.caseId;
  }

  aclrtDestroyStream(stream);
  aclrtResetDevice(0);
  aclFinalize();
#if defined(__linux__)
  if (refHandle != nullptr) dlclose(refHandle);
#endif
  if (exitCode != 0) return exitCode;
  std::printf("multiops_bench ok (%zu cases: %s) abi=%d artifact=%s\\n", cases.size(), executedIds.c_str(), multiops_abi_version(), artifactPath.c_str());
  if (pairedMode) {
    std::printf("%s\\n", multiops_paired_json(
        pairedPhaseLatencyUs[0], pairedPhaseLatencyUs[1],
        pairedPhaseLatencyUs[2], pairedPhaseLatencyUs[3]).c_str());
    std::fflush(stdout);
  }
  return 0;
}
`;
}

export function buildPythonDtypeAndTensorHelpers(): string {
  return `def _dtype_from_name(name: str) -> torch.dtype:
    mapping = {
        "FP16": torch.float16,
        "FLOAT16": torch.float16,
        "HALF": torch.float16,
        "BF16": torch.bfloat16,
        "BFLOAT16": torch.bfloat16,
        "FP32": torch.float32,
        "FLOAT32": torch.float32,
        "FLOAT": torch.float32,
        "FP64": torch.float64,
        "FLOAT64": torch.float64,
        "DOUBLE": torch.float64,
        "INT32": torch.int32,
        "INT64": torch.int64,
        "INT8": torch.int8,
        "UINT8": torch.uint8,
        "BOOL": torch.bool,
    }
    key = str(name).strip().upper()
    if key not in mapping:
        raise ValueError(f"Unsupported tensor dtype '{name}' in frozen verification manifest")
    return mapping[key]


def _abi_dtype_code(dtype: torch.dtype) -> int:
    # The device ABI has no FP64 element width; mapping float64 onto FP32 would make
    # the kernel read/write with the wrong stride, so reject it explicitly instead.
    mapping = {
        torch.float16: 0,
        torch.bfloat16: 1,
        torch.float32: 2,
        torch.int32: 3,
        torch.int64: 4,
        torch.int8: 5,
        torch.uint8: 6,
        torch.bool: 7,
    }
    if dtype not in mapping:
        raise ValueError(f"Device ABI v2 does not support tensor dtype {dtype} (FP64 is CPU-golden only)")
    return mapping[dtype]


def _init_output_tensor(shape, dtype: torch.dtype, device, mode: str) -> torch.Tensor:
    if mode == "default":
        return torch.empty(tuple(shape), dtype=dtype, device=device).contiguous()
    if mode == "zero":
        return torch.zeros(tuple(shape), dtype=dtype, device=device).contiguous()
    if mode == "dirty_nan":
        if dtype.is_floating_point:
            return torch.full(tuple(shape), float("nan"), dtype=dtype, device=device).contiguous()
        if dtype == torch.bool:
            return torch.ones(tuple(shape), dtype=torch.bool, device=device).contiguous()
        numel = math.prod(int(d) for d in shape) if shape else 1
        return (
            torch.full((numel * _element_size(dtype),), 0xA5, dtype=torch.uint8, device=device)
            .view(dtype)
            .reshape(tuple(shape))
            .contiguous()
        )
    if mode == "dirty_magic":
        if dtype == torch.bool:
            return torch.ones(tuple(shape), dtype=torch.bool, device=device).contiguous()
        numel = math.prod(int(d) for d in shape) if shape else 1
        return (
            torch.full((numel * _element_size(dtype),), 0x5A, dtype=torch.uint8, device=device)
            .view(dtype)
            .reshape(tuple(shape))
            .contiguous()
        )
    raise ValueError(f"Unsupported gm_init_mode '{mode}'")


def _make_input_tensor(shape, dtype: torch.dtype, tc: dict):
    dist = str(tc.get("distribution", "normal")).lower()
    value_range = tc.get("valueRange")
    if dtype == torch.bool:
        return torch.randint(0, 2, tuple(shape), dtype=torch.int64).bool()
    if dtype in (torch.int8, torch.uint8, torch.int32, torch.int64):
        if isinstance(value_range, list) and len(value_range) == 2:
            lo = int(value_range[0])
            hi = max(lo + 1, int(value_range[1]) + 1)
        elif dtype == torch.int8:
            lo, hi = -8, 8
        elif dtype == torch.uint8:
            lo, hi = 0, 16
        elif dist == "near_zero":
            lo, hi = -8, 8
        else:
            lo, hi = -100, 100
        if dtype == torch.int8:
            lo = max(-128, lo)
            hi = min(128, max(lo + 1, hi))
        elif dtype == torch.uint8:
            lo = max(0, lo)
            hi = min(256, max(lo + 1, hi))
        return torch.randint(lo, hi, tuple(shape), dtype=dtype)
    if isinstance(value_range, list) and len(value_range) == 2:
        lo, hi = float(value_range[0]), float(value_range[1])
        return (torch.rand(*shape, dtype=torch.float32) * (hi - lo) + lo).to(dtype)
    if dist == "uniform":
        return (torch.rand(*shape, dtype=torch.float32) * 2.0 - 1.0).to(dtype)
    t = torch.randn(*shape, dtype=torch.float32)
    if dist == "near_zero":
        t = t * 1e-3
    elif dist == "mixed_scale":
        t = t * 10.0
    return t.to(dtype)


def _normalize_tensor_outputs(raw):
    if isinstance(raw, (tuple, list)):
        return [torch.as_tensor(item) for item in raw]
    return [torch.as_tensor(raw)]


def _is_integral_dtype(dtype: torch.dtype) -> bool:
    return dtype in (torch.bool, torch.int8, torch.uint8, torch.int32, torch.int64)


def _check_tensor_contract(spec: dict, tensor: torch.Tensor, role: str):
    want_shape = tuple(int(x) for x in spec["shape"])
    if tuple(tensor.shape) != want_shape:
        return f"{role} '{spec['name']}' shape mismatch: manifest {list(want_shape)}, got {list(tensor.shape)}"
    want_dtype = _dtype_from_name(spec["dtype"])
    if tensor.dtype != want_dtype:
        # The high-precision CPU golden (and a baseline that falls back to it) may be
        # represented in float64 for float outputs.
        if not (
            role in ("golden", "baseline")
            and want_dtype.is_floating_point
            and tensor.dtype == torch.float64
        ):
            return f"{role} '{spec['name']}' dtype mismatch: manifest {spec['dtype']}, got {tensor.dtype}"
    return None


def _evaluate_tensor(spec: dict, golden_t: torch.Tensor, baseline_t: torch.Tensor, actual_t: torch.Tensor):
    mismatch = (
        _check_tensor_contract(spec, golden_t, "golden")
        or _check_tensor_contract(spec, baseline_t, "baseline")
        or _check_tensor_contract(spec, actual_t, "actual")
    )
    if mismatch is not None:
        return {
            "passed": False,
            "totalElements": int(golden_t.numel()),
            "hasNanOrInf": False,
            "elementwiseFailCount": int(golden_t.numel()) or 1,
            "maxRelError": 1e30,
            "maxAbsError": 1e30,
            "rmse": 1e30,
            "rmseBaseline": 0.0,
            "errorBalance": 0.0,
            "absErrorBalance": 1e30,
            "reason": mismatch,
            "contractMismatch": True,
        }

    want_dtype = _dtype_from_name(spec["dtype"])
    if _is_integral_dtype(want_dtype):
        # Move both sides to CPU first, then compare in the NATIVE integer/bool dtype.
        # Casting to int64 or comparing across devices can hide large-value differences.
        g = golden_t.detach().cpu().reshape(-1)
        m = actual_t.detach().cpu().reshape(-1)
        if g.numel() == 0:
            raise ValueError("Empty tensor in integral comparison")
        if g.dtype != m.dtype:
            raise ValueError(f"Integral comparison dtype mismatch: golden={g.dtype}, actual={m.dtype}")
        fail_count = int((m != g).sum().item())
        return {
            "passed": fail_count == 0,
            "totalElements": int(g.numel()),
            "hasNanOrInf": False,
            "elementwiseFailCount": fail_count,
            "maxRelError": 0.0,
            "maxAbsError": 0.0 if fail_count == 0 else 1e30,
            "rmse": 0.0 if fail_count == 0 else 1e30,
            "rmseBaseline": 0.0,
            "errorBalance": 0.0,
            "absErrorBalance": 0.0 if fail_count == 0 else 1e30,
            "reason": None,
            "contractMismatch": False,
        }

    # Bring tensors back to CPU before promoting to float64; never request an FP64 cast on
    # the NPU device.
    g = golden_t.detach().cpu().to(torch.float64).reshape(-1)
    b = baseline_t.detach().cpu().to(torch.float64).reshape(-1)
    m = actual_t.detach().cpu().to(torch.float64).reshape(-1)
    total = int(g.numel())
    if total == 0:
        raise ValueError("Empty tensor in double-golden evaluation")

    has_nan_or_inf = bool(
        (not torch.isfinite(g).all())
        or (not torch.isfinite(b).all())
        or (not torch.isfinite(m).all())
    )
    if has_nan_or_inf:
        return {
            "passed": False,
            "totalElements": total,
            "hasNanOrInf": True,
            "elementwiseFailCount": total,
            "maxRelError": 1e30,
            "maxAbsError": 1e30,
            "rmse": 1e30,
            "rmseBaseline": 0.0,
            "errorBalance": 0.0,
            "absErrorBalance": 1e30,
            "reason": "NaN/Inf detected",
            "contractMismatch": False,
        }

    tau = float(POLICY["tau"])
    delta = float(POLICY["delta"])
    eta = float(POLICY["eta"])
    k = float(POLICY["k"])
    k_rmse = float(POLICY["kRmse"])
    eps_rmse = float(POLICY["epsRmse"])
    eps_eb = float(POLICY["epsEb"])

    abs_g = torch.abs(g)
    diff_actual = m - g
    abs_diff_actual = torch.abs(diff_actual)
    abs_diff_base = torch.abs(b - g)

    normal_mask = abs_g >= tau
    small_mask = ~normal_mask

    fail_count = 0
    max_rel = 0.0
    max_abs = 0.0

    if bool(normal_mask.any()):
        rel_actual = abs_diff_actual[normal_mask] / abs_g[normal_mask]
        rel_base = abs_diff_base[normal_mask] / abs_g[normal_mask]
        rel_limit = torch.clamp(k * rel_base, min=eta)
        max_rel = float(rel_actual.max().item())
        fail_count += int((rel_actual > rel_limit).sum().item())

    if bool(small_mask.any()):
        small_abs = abs_diff_actual[small_mask]
        max_abs = float(small_abs.max().item())
        fail_count += int((small_abs > delta).sum().item())

    rmse_actual = float(torch.sqrt(torch.mean(diff_actual * diff_actual)).item())
    rmse_base = float(torch.sqrt(torch.mean(abs_diff_base * abs_diff_base)).item())
    rmse_thresh = max(k_rmse * rmse_base, eps_rmse)
    rmse_passed = rmse_actual <= rmse_thresh

    denom = torch.clamp(abs_g, min=tau)
    eb = float(torch.mean(diff_actual / denom).item())
    abs_eb = abs(eb)
    eb_passed = abs_eb <= eps_eb

    passed = (fail_count == 0) and rmse_passed and eb_passed
    return {
        "passed": passed,
        "totalElements": total,
        "hasNanOrInf": False,
        "elementwiseFailCount": fail_count,
        "maxRelError": max_rel,
        "maxAbsError": max_abs,
        "rmse": rmse_actual,
        "rmseBaseline": rmse_base,
        "errorBalance": eb,
        "absErrorBalance": abs_eb,
        "reason": None,
        "contractMismatch": False,
    }


def _evaluate_case_outputs(case_spec: dict, golden_list, baseline_list, actual_list):
    specs = case_spec["outputs"]
    if len(golden_list) != len(specs):
        raise ValueError(
            f"Reference output arity mismatch for case '{case_spec['caseId']}': manifest declares {len(specs)}, golden returned {len(golden_list)}"
        )
    if len(baseline_list) != len(golden_list) or len(actual_list) != len(golden_list):
        raise ValueError(
            f"Output arity mismatch for case '{case_spec['caseId']}': golden={len(golden_list)}, baseline={len(baseline_list)}, actual={len(actual_list)}"
        )
    evals = [
        _evaluate_tensor(spec, g, b, a)
        for (spec, g, b, a) in zip(specs, golden_list, baseline_list, actual_list)
    ]
    return {
        "passed": all(e["passed"] for e in evals),
        "totalElements": sum(e["totalElements"] for e in evals),
        "hasNanOrInf": any(e["hasNanOrInf"] for e in evals),
        "elementwiseFailCount": sum(e["elementwiseFailCount"] for e in evals),
        "maxRelError": max(e["maxRelError"] for e in evals),
        "maxAbsError": max(e["maxAbsError"] for e in evals),
        "rmse": max(e["rmse"] for e in evals),
        "rmseBaseline": max(e["rmseBaseline"] for e in evals),
        "errorBalance": max(evals, key=lambda e: e["absErrorBalance"])["errorBalance"],
        "absErrorBalance": max(e["absErrorBalance"] for e in evals),
        "reason": next((e["reason"] for e in evals if e.get("reason")), None),
        "contractMismatch": any(e.get("contractMismatch") for e in evals),
    }


def _element_size(dtype: torch.dtype) -> int:
    return torch.empty((), dtype=dtype).element_size()


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()



def _tensor_to_raw_bytes(tensor: torch.Tensor) -> bytes:
    """Raw bytes via a uint8 view so BF16 (no NumPy dtype) serialises correctly."""
    return tensor.detach().cpu().contiguous().view(torch.uint8).numpy().tobytes()


def _raw_bytes_to_tensor(data: bytes, dtype: torch.dtype, shape) -> torch.Tensor:
    elem = _element_size(dtype)
    if elem <= 0 or len(data) % elem != 0:
        raise ValueError(f"raw byte length {len(data)} is not divisible by element size {elem}")
    tensor = torch.frombuffer(bytearray(data), dtype=torch.uint8).view(dtype)
    expected = 1
    for dim in shape:
        expected *= int(dim)
    if tensor.numel() != expected:
        raise ValueError(f"raw byte payload holds {tensor.numel()} elements, expected {expected}")
    return tensor.reshape(tuple(int(d) for d in shape))


def _write_input_pack(cpu_inputs, case_spec, io_dir: Path):
    io_dir.mkdir(parents=True, exist_ok=True)
    meta = {"tensors": []}
    payload = bytearray()
    for tensor, spec in zip(cpu_inputs, case_spec["inputs"]):
        raw = _tensor_to_raw_bytes(tensor)
        meta["tensors"].append({
            "name": spec["name"],
            "shape": [int(x) for x in spec["shape"]],
            "dtype": str(spec["dtype"]).upper(),
            "numel": int(tensor.numel()),
            "bytes": len(raw),
            "offset": len(payload),
        })
        payload.extend(raw)
    meta_path = io_dir / "inputs.json"
    bin_path = io_dir / "inputs.bin"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    bin_path.write_bytes(bytes(payload))
    return meta_path, bin_path


def _run_isolated_worker(args, case_spec, cpu_inputs, io_dir: Path, patterns=None):
    worker = Path(args.worker_script)
    if not worker.is_file():
        raise RuntimeError(f"runner-owned worker script is missing: {worker}")
    in_meta, in_bin = _write_input_pack(cpu_inputs, case_spec, io_dir)
    case_path = io_dir / "case.json"
    case_path.write_text(json.dumps(case_spec), encoding="utf-8")
    out_meta_path = io_dir / "outputs.json"
    out_bin_path = io_dir / "outputs.bin"
    abi_version = int(args.abi_version) if int(args.abi_version) > 0 else int(DEFAULT_ABI_VERSION)
    isolation = []
    if args.isolation_command:
        isolation = json.loads(args.isolation_command)
        if not isinstance(isolation, list) or any(not isinstance(part, str) for part in isolation):
            raise RuntimeError("isolation command must be a JSON string array")
    # The trusted parent (this process) owns the golden reference; only the candidate
    # worker is launched through the restricted isolation command.
    worker_cmd = isolation + [
        sys.executable, str(worker),
        "--so", args.so,
        "--abi-version", str(abi_version),
        "--expect-so-sha256", str(args.expect_so_sha256 or ""),
        "--case-json", str(case_path),
        "--input-meta", str(in_meta),
        "--input-bin", str(in_bin),
        "--output-meta", str(out_meta_path),
        "--output-bin", str(out_bin_path),
    ]
    if patterns is not None:
        worker_cmd.extend([
            "--gm-init-patterns", ",".join(patterns),
            "--dirty-output-bin", str(io_dir / "dirty_outputs.bin"),
        ])
    worker_env = None
    if isolation:
        worker_env = {
            key: os.environ[key]
            for key in (
                "PATH",
                "HOME",
                "LD_LIBRARY_PATH",
                "PYTHONPATH",
                "ASCEND_HOME_PATH",
                "ASCEND_OPP_PATH",
                "ASCEND_RT_VISIBLE_DEVICES",
            )
            if key in os.environ
        }
    proc = subprocess.run(
        worker_cmd,
        capture_output=True,
        text=True,
        env=worker_env,
    )
    if not out_meta_path.exists():
        raise RuntimeError(
            f"isolated worker produced no metadata (exit {proc.returncode}): {proc.stderr[-800:]}"
        )
    meta = json.loads(out_meta_path.read_text(encoding="utf-8"))
    if not meta.get("ok"):
        raise RuntimeError(f"isolated worker {meta.get('stage')} failure: {meta.get('error')}")
    if proc.returncode != 0:
        raise RuntimeError(f"isolated worker exited with code {proc.returncode}")
    if int(meta.get("abiVersion", -1)) != abi_version:
        raise RuntimeError(f"worker reported ABI {meta.get('abiVersion')} but {abi_version} was requested")
    if args.expect_so_sha256 and str(meta.get("soSha256", "")) != args.expect_so_sha256:
        raise RuntimeError(
            f"worker loaded library SHA-256 {meta.get('soSha256')} but {args.expect_so_sha256} was expected"
        )
    if args.require_npu and str(meta.get("device", "")) == "cpu":
        raise RuntimeError("candidate worker fell back to CPU; real-device verification requires NPU")
    output_specs = case_spec["outputs"]
    reported = meta.get("outputs") or []
    if len(reported) != len(output_specs):
        raise RuntimeError(
            f"worker output arity mismatch: manifest={len(output_specs)}, worker={len(reported)}"
        )
    data = out_bin_path.read_bytes()
    actual = []
    for spec, out in zip(output_specs, reported):
        dtype = _dtype_from_name(spec["dtype"])
        expected_shape = [int(x) for x in spec["shape"]]
        if str(out.get("name")) != str(spec["name"]):
            raise RuntimeError(f"worker output name mismatch: {out.get('name')} vs {spec['name']}")
        if [int(x) for x in out.get("shape") or []] != expected_shape:
            raise RuntimeError(f"worker output shape mismatch for '{spec['name']}'")
        if str(out.get("dtype", "")).upper() != str(spec["dtype"]).upper():
            raise RuntimeError(f"worker output dtype mismatch for '{spec['name']}'")
        numel = 1
        for dim in expected_shape:
            numel *= int(dim)
        if int(out.get("numel", -1)) != int(numel):
            raise RuntimeError(f"worker output numel mismatch for '{spec['name']}'")
        if int(out.get("bytes", -1)) != int(numel) * _element_size(dtype):
            raise RuntimeError(f"worker output byte size mismatch for '{spec['name']}'")
        offset = int(out.get("offset", -1))
        byte_count = int(out["bytes"])
        if offset < 0 or offset + byte_count > len(data):
            raise RuntimeError(f"worker output offset out of range for '{spec['name']}'")
        chunk = data[offset : offset + byte_count]
        if len(chunk) != byte_count:
            raise RuntimeError(f"worker output payload truncated for '{spec['name']}'")
        actual.append(_raw_bytes_to_tensor(bytes(chunk), dtype, expected_shape).clone())
    return actual, meta


def _select_cases(cases: list, *, smoke_only: bool, max_cases: int, requested_ids):
    if requested_ids:
        wanted = [cid for cid in str(requested_ids).split(",") if cid]
        known = {c["caseId"]: c for c in cases}
        missing = [cid for cid in wanted if cid not in known]
        if missing:
            raise ValueError(f"Requested verification case ID(s) not found in manifest: {missing}")
        return [known[cid] for cid in wanted]
    if not smoke_only and max_cases <= 0:
        return list(cases)
    limit = max_cases if max_cases > 0 else 2
    selected = []
    for cid in (MANIFEST.get("primaryCaseId"), MANIFEST.get("tailCaseId"), MANIFEST.get("boundaryCaseId")):
        if cid is None:
            continue
        for c in cases:
            if c["caseId"] == cid and c not in selected and len(selected) < limit:
                selected.append(c)
    for c in cases:
        if len(selected) >= limit:
            break
        if c not in selected:
            selected.append(c)
    return selected[:limit]`;
}

function buildPythonAbiV2LoaderBlock(): string {
  return `class MultiOpsTensorDesc(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.c_void_p),
        ("ndim", ctypes.c_int64),
        ("shape", ctypes.c_int64 * 8),
        ("dtype", ctypes.c_int32),
        ("numel", ctypes.c_int64),
    ]


def _to_tensor_desc(t: torch.Tensor) -> MultiOpsTensorDesc:
    desc = MultiOpsTensorDesc()
    desc.data = ctypes.c_void_p(int(t.data_ptr()))
    ndim = int(t.ndim)
    if ndim > 8:
        raise ValueError(f"Tensor ndim={ndim} exceeds MultiOpsTensorDesc max 8 dims")
    if ndim < 0:
        raise ValueError(f"Tensor ndim={ndim} is invalid")
    desc.ndim = ndim
    for i in range(8):
        desc.shape[i] = int(t.shape[i]) if i < ndim else 0
    desc.dtype = _abi_dtype_code(t.dtype)
    desc.numel = int(t.numel())
    return desc


def _load_candidate_runner(work_dir: Path, eps_default: float, so_path=None, forced_abi=None):
    candidate_path = Path(so_path) if so_path else (work_dir / "build" / "libmultiops_op.so")
    if candidate_path.exists():
        lib = ctypes.CDLL(str(candidate_path))
        declared = None
        if hasattr(lib, "multiops_abi_version"):
            lib.multiops_abi_version.argtypes = []
            lib.multiops_abi_version.restype = ctypes.c_int
            declared = int(lib.multiops_abi_version())
        if forced_abi is not None:
            # Even a forced adapter must verify the exported version instead of trusting it.
            if declared is not None and declared != int(forced_abi):
                raise ValueError(
                    f"library exports ABI {declared} but adapter {int(forced_abi)} was forced"
                )
            if declared is None and int(forced_abi) != 1:
                raise ValueError("library exports no multiops_abi_version; only explicit legacy v1 is allowed")
            abi_version = int(forced_abi)
        else:
            if declared is None:
                raise ValueError(
                    "library exports no multiops_abi_version and no legacy-v1 project declaration is available"
                )
            abi_version = declared

        if abi_version not in (1, 2):
            raise ValueError(f"Unknown ABI version {abi_version}; only explicit v1/v2 are accepted")

        if abi_version == 2 and hasattr(lib, "launch_op"):
            lib.launch_op.argtypes = [
                ctypes.c_int32,
                ctypes.POINTER(MultiOpsTensorDesc),
                ctypes.c_int32,
                ctypes.POINTER(MultiOpsTensorDesc),
                ctypes.c_char_p,
                ctypes.c_void_p,
            ]
            lib.launch_op.restype = ctypes.c_int

            def _prepare_abi_v2(*tensors, output_specs=None, attrs=None, gm_init_mode="default"):
                """Allocate outputs, descriptors, attrs and stream exactly once.

                The returned closure only calls launch_op; the benchmark may therefore
                time it with NPU events without allocating inside the measurement window.
                """
                contig_inputs = [t.contiguous() for t in tensors]
                if not output_specs:
                    raise ValueError("ABI v2 runner requires explicit manifest output specs")
                dev = contig_inputs[0].device
                out_tensors = [
                    _init_output_tensor(tuple(shp), dt, dev, gm_init_mode)
                    for (shp, dt) in output_specs
                ]
                in_arr = (MultiOpsTensorDesc * len(contig_inputs))(*[_to_tensor_desc(t) for t in contig_inputs])
                out_arr = (MultiOpsTensorDesc * len(out_tensors))(*[_to_tensor_desc(t) for t in out_tensors])
                attrs_bytes = json.dumps(attrs or {}).encode("utf-8")
                stream = (
                    torch.npu.current_stream().npu_stream
                    if (hasattr(torch, "npu") and torch.npu.is_available())
                    else 0
                )

                def _launch():
                    rc = lib.launch_op(
                        len(contig_inputs),
                        in_arr,
                        len(out_tensors),
                        out_arr,
                        attrs_bytes,
                        stream,
                    )
                    if rc != 0:
                        raise RuntimeError(f"launch_op (ABI v2) rejected the tensor contract with status {rc}")
                    return out_tensors[0] if len(out_tensors) == 1 else tuple(out_tensors)

                return _launch

            def _run_abi_v2(*tensors, output_specs=None, attrs=None, gm_init_mode="default"):
                return _prepare_abi_v2(
                    *tensors,
                    output_specs=output_specs,
                    attrs=attrs,
                    gm_init_mode=gm_init_mode,
                )()

            _run_abi_v2.prepare = _prepare_abi_v2

            return _run_abi_v2, 2

        if abi_version == 1 and hasattr(lib, "launch_op"):
            lib.launch_op.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_int64,
                ctypes.c_int64,
                ctypes.c_float,
                ctypes.c_void_p,
            ]
            lib.launch_op.restype = ctypes.c_int

            def _prepare_legacy_abi(*tensors, output_specs=None, attrs=None, eps=eps_default, gm_init_mode="default"):
                """Allocate the output and prepare all launch arguments once."""
                x = tensors[0].contiguous()
                second = tensors[1].contiguous() if len(tensors) > 1 else x
                if output_specs:
                    shp, dt = output_specs[0]
                    y = _init_output_tensor(tuple(shp), dt, x.device, gm_init_mode)
                else:
                    y = _init_output_tensor(tuple(x.shape), x.dtype, x.device, gm_init_mode)
                cols = int(x.shape[-1]) if x.ndim >= 1 else int(x.numel())
                rows = int(x.numel() // cols) if cols > 0 else 1
                eff_eps = float((attrs or {}).get("eps", eps))
                stream = (
                    torch.npu.current_stream().npu_stream
                    if (hasattr(torch, "npu") and torch.npu.is_available())
                    else 0
                )

                def _launch():
                    rc = lib.launch_op(
                        x.data_ptr(),
                        second.data_ptr(),
                        y.data_ptr(),
                        rows,
                        cols,
                        eff_eps,
                        stream,
                    )
                    if rc != 0:
                        raise RuntimeError(f"launch_op (legacy ABI v1) returned non-zero status {rc}")
                    return y

                return _launch

            def _run_legacy_abi(*tensors, output_specs=None, attrs=None, eps=eps_default, gm_init_mode="default"):
                return _prepare_legacy_abi(
                    *tensors,
                    output_specs=output_specs,
                    attrs=attrs,
                    eps=eps,
                    gm_init_mode=gm_init_mode,
                )()

            _run_legacy_abi.prepare = _prepare_legacy_abi

            return _run_legacy_abi, 1

        raise RuntimeError(f"ABI v{abi_version} adapter is not available in {candidate_path}")

    if so_path:
        raise RuntimeError(f"runner-built library is missing: {candidate_path}")

    build_dir = work_dir / "build"
    for search_dir in (work_dir, build_dir):
        if search_dir.exists():
            sys.path.insert(0, str(search_dir))
            for so_file in sorted(search_dir.glob("*.so")):
                try:
                    torch.ops.load_library(str(so_file))
                except Exception:
                    pass
    if hasattr(torch.ops, "custom_ops") and hasattr(torch.ops.custom_ops, OPERATOR_NAME):
        return getattr(torch.ops.custom_ops, OPERATOR_NAME), 0
    raise RuntimeError(f"Cannot locate compiled libmultiops_op.so or custom_ops in {work_dir}")`;
}

function resolveManifestForContract(
  contract: FrozenSpecContract,
  manifest: CaseManifest | undefined,
): CaseManifest {
  if (manifest !== undefined) {
    return manifest;
  }
  return buildCaseManifest(
    {
      randomSeed: 2026,
      cases: contract.inputs[0]?.targetShapes.map((shape, idx) => ({
        caseId: `default_${idx}`,
        category: idx === 0 ? 'normal' : 'normal',
        inputShapes: Object.fromEntries(
          contract.inputs.map((inp) => [inp.name, inp.targetShapes[idx] ?? inp.targetShapes[0] ?? shape]),
        ),
        outputShapes: Object.fromEntries(
          contract.outputs.map((out) => [out.name, out.targetShapes[idx] ?? out.targetShapes[0] ?? shape]),
        ),
      })) ?? [
        {
          caseId: 'default_0',
          category: 'normal',
          inputShapes: Object.fromEntries(
            contract.inputs.map((inp) => [inp.name, inp.targetShapes[0] ?? [16, 1024]]),
          ),
        },
      ],
    },
    contract,
  );
}

/**
 * Generate the A5 Python double-golden verification script (`python/verify_double_golden.py`)
 * driven by the explicit, versioned frozen case manifest. Supports generic ABI v2 plus a
 * legacy v1 adapter, strict reference contract checks, and exact integer/bool comparison.
 */
export function buildA5DoubleGoldenScript(
  contract: FrozenSpecContract,
  manifest?: CaseManifest,
  options?: { abiVersion?: 1 | 2 },
): string {
  const policyJson = JSON.stringify(contract.accuracyPolicy);
  const goldenRelPath = JSON.stringify(contract.frozenFiles.goldenScriptRelPath);
  const operatorName = JSON.stringify(contract.operatorName);
  const resolvedManifest = resolveManifestForContract(contract, manifest);
  const manifestJson = JSON.stringify(resolvedManifest);
  const attributesJson = JSON.stringify(contract.attributes ?? {});
  const defaultAbiVersion = options?.abiVersion ?? 2;

  return `#!/usr/bin/env python3
"""Auto-generated Ascend A5 double-golden verifier for ${contract.operatorName}."""

import argparse
import ctypes
import hashlib
import importlib.util
import inspect
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import torch
try:
    import torch_npu  # noqa: F401
except ImportError:
    torch_npu = None

OPERATOR_NAME = ${operatorName}
GOLDEN_REL_PATH = ${goldenRelPath}
ATTRIBUTES = json.loads(${JSON.stringify(attributesJson)})
POLICY = json.loads(${JSON.stringify(policyJson)})
MANIFEST = json.loads(${JSON.stringify(manifestJson)})
CASES = MANIFEST["cases"]
DEFAULT_ABI_VERSION = ${defaultAbiVersion}
JSON_BEGIN = ${JSON.stringify(MULTIOPS_JSON_BEGIN_MARKER)}
JSON_END = ${JSON.stringify(MULTIOPS_JSON_END_MARKER)}


${buildPythonDtypeAndTensorHelpers()}


def _load_golden_module(golden_path: Path):
    spec = importlib.util.spec_from_file_location("multiops_frozen_golden", str(golden_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Failed to load golden reference module: {golden_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _verify_frozen_manifest_entries(frozen_dir: Path) -> None:
    """Check every file protected by manifest.sha256, especially the golden actually opened."""
    manifest_path = frozen_dir / "manifest.sha256"
    if not manifest_path.is_file():
        raise RuntimeError(f"frozen manifest is missing: {manifest_path}")
    covered = set()
    for line in manifest_path.read_text(encoding="utf-8").splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, rel = parts[0].strip(), parts[1].strip().lstrip("*")
        target = frozen_dir / rel
        if not target.is_file():
            raise RuntimeError(f"manifest lists missing frozen file: {rel}")
        actual = _sha256_file(target)
        if actual != digest:
            raise RuntimeError(
                f"frozen file SHA-256 mismatch for {rel}: manifest {digest}, actual {actual}"
            )
        covered.add(rel)
    if GOLDEN_REL_PATH not in covered:
        raise RuntimeError(
            f"golden reference {GOLDEN_REL_PATH} is not covered by manifest.sha256"
        )


def _call_ref(fn, tensors, attrs: dict):
    sig = inspect.signature(fn)
    params = list(sig.parameters.values())
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
    if has_var_kw:
        return fn(*tensors, **attrs)
    kwargs = {}
    for p in params[len(tensors):]:
        if p.name in attrs and p.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            kwargs[p.name] = attrs[p.name]
    if kwargs:
        return fn(*tensors, **kwargs)
    return fn(*tensors)


def _require_high_precision_golden(golden_list):
    for index, tensor in enumerate(golden_list):
        if (
            isinstance(tensor, torch.Tensor)
            and tensor.is_floating_point()
            and tensor.dtype not in (torch.float32, torch.float64)
        ):
            raise RuntimeError(
                f"compute_golden returned low-precision output[{index}] dtype={tensor.dtype}; "
                "upcast inputs inside compute_golden to torch.float64 and return "
                "torch.float64/torch.float32 (the contract inputs are passed in their original dtype)"
            )


def _resolve_ref_fns(golden_mod):
    golden_fn = getattr(golden_mod, "compute_golden", None) or getattr(golden_mod, "golden_reference", None)
    if golden_fn is None:
        raise RuntimeError(
            "Frozen golden script must define compute_golden(...) or golden_reference(...)"
        )
    baseline_fn = (
        getattr(golden_mod, "compute_baseline", None)
        or getattr(golden_mod, "baseline_reference", None)
        or golden_fn
    )
    return golden_fn, baseline_fn


${buildPythonAbiV2LoaderBlock()}


def _emit(report):
    print(JSON_BEGIN)
    print(json.dumps(report))
    print(JSON_END)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--frozen-dir", required=True)
    parser.add_argument("--smoke-only", action="store_true")
    parser.add_argument("--max-cases", type=int, default=0)
    parser.add_argument("--case-ids", default="")
    parser.add_argument("--worker-script", default="")
    parser.add_argument("--so", default="")
    parser.add_argument("--abi-version", type=int, default=0)
    parser.add_argument("--expect-so-sha256", default="")
    parser.add_argument("--expect-frozen-sha256", default="")
    parser.add_argument("--require-npu", action="store_true")
    parser.add_argument("--isolation-command", default="")
    parser.add_argument("--gm-init-mode", default="default")
    parser.add_argument("--determinism-runs", type=int, default=1)
    parser.add_argument("--determinism-patterns", default="")
    args = parser.parse_args()

    work_dir = Path(args.work_dir)
    frozen_dir = Path(args.frozen_dir)
    gm_init_mode = str(args.gm_init_mode or "default")
    determinism_runs = int(args.determinism_runs)
    determinism_patterns_arg = str(args.determinism_patterns or "")
    determinism_enabled = (
        determinism_runs >= 2 or gm_init_mode != "default" or bool(determinism_patterns_arg.strip())
    )
    if determinism_patterns_arg.strip():
        reset_patterns = [p.strip() for p in determinism_patterns_arg.split(",") if p.strip()]
    elif determinism_runs >= 2:
        _cycle = ["zero", "dirty_nan", "dirty_magic", "dirty_nan", "zero"]
        reset_patterns = [_cycle[i % len(_cycle)] for i in range(determinism_runs)]
    else:
        reset_patterns = [gm_init_mode]
    if not reset_patterns:
        reset_patterns = [gm_init_mode]
    expect_dirty = any(p.startswith("dirty_") for p in reset_patterns)
    executed_ids = []
    use_worker = bool(args.worker_script)
    abi_version = int(args.abi_version) if int(args.abi_version) > 0 else int(DEFAULT_ABI_VERSION)
    report_device = "cpu"
    loaded_so_sha256 = ""
    frozen_manifest_sha256 = ""

    if hasattr(torch, "npu") and torch.npu.is_available():
        torch.npu.set_device(0)

    try:
        # Independently prove the artifacts that will actually be used.
        manifest_path = frozen_dir / "manifest.sha256"
        if manifest_path.is_file():
            frozen_manifest_sha256 = _sha256_file(manifest_path)
        _verify_frozen_manifest_entries(frozen_dir)
        if args.expect_frozen_sha256:
            if not frozen_manifest_sha256:
                raise RuntimeError(f"frozen manifest is missing: {manifest_path}")
            if frozen_manifest_sha256 != args.expect_frozen_sha256:
                raise RuntimeError(
                    f"frozen manifest SHA-256 mismatch: read {frozen_manifest_sha256}, expected {args.expect_frozen_sha256}"
                )
        if args.expect_so_sha256:
            if not args.so:
                raise RuntimeError("expected artifact SHA-256 was provided without an --so path")
            loaded_so_sha256 = _sha256_file(Path(args.so))
            if loaded_so_sha256 != args.expect_so_sha256:
                raise RuntimeError(
                    f"candidate library SHA-256 mismatch: opened {loaded_so_sha256}, expected {args.expect_so_sha256}"
                )
        eps_default = float(ATTRIBUTES.get("eps", 1e-6))
        golden_mod = _load_golden_module(frozen_dir / GOLDEN_REL_PATH)
        golden_fn, baseline_fn = _resolve_ref_fns(golden_mod)
        if use_worker:
            # Candidate native code runs in an isolated worker process; the parent never
            # loads the candidate library itself.
            if not args.so:
                raise RuntimeError("isolated verification requires the runner-built --so path")
            candidate_fn = None
            device = "npu:0" if (hasattr(torch, "npu") and torch.npu.is_available()) else "cpu"
            report_device = device
        else:
            candidate_fn, abi_version = _load_candidate_runner(work_dir, eps_default)
            device = "npu:0" if (hasattr(torch, "npu") and torch.npu.is_available()) else "cpu"
            report_device = device
        selected = _select_cases(
            CASES,
            smoke_only=bool(args.smoke_only),
            max_cases=int(args.max_cases),
            requested_ids=args.case_ids,
        )
    except Exception as exc:
        _emit({
            "passed": False,
            "cases": [],
            "worstMaxRelError": 0.0,
            "worstMaxAbsError": 0.0,
            "worstRmse": 0.0,
            "worstAbsErrorBalance": 0.0,
            "failedCaseIds": [],
            "executedCaseIds": executed_ids,
            "abiVersion": abi_version,
            "device": report_device,
            "soSha256": loaded_so_sha256,
            "manifestSha256": frozen_manifest_sha256,
            "toolFailure": True,
            "error": str(exc),
        })
        sys.exit(3)

    case_results = []
    failed_case_ids = []
    worst_rel = 0.0
    worst_abs = 0.0
    worst_rmse = 0.0
    worst_abs_eb = 0.0
    gm_cases_checked = 0
    gm_cases_passed = 0
    dirty_failed_case_ids = []
    poison_residue_detected = False
    case_run_hashes = {}
    mismatched_case_ids = []

    for case_spec in selected:
        case_id = case_spec["caseId"]
        executed_ids.append(case_id)
        seed = int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026)))
        # The manifest already carries contract defaults merged with per-case overrides.
        case_attrs = dict(case_spec.get("attrs") or {})
        torch.manual_seed(seed)

        try:
            cpu_inputs = [
                _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
                for spec in case_spec["inputs"]
            ]

            golden_list = _normalize_tensor_outputs(_call_ref(golden_fn, cpu_inputs, case_attrs))
            _require_high_precision_golden(golden_list)
            baseline_device_inputs = (
                [t.to(device) for t in cpu_inputs] if not use_worker else cpu_inputs
            )
            try:
                baseline_list = _normalize_tensor_outputs(
                    _call_ref(baseline_fn, baseline_device_inputs, case_attrs)
                )
            except Exception:
                baseline_list = _normalize_tensor_outputs(_call_ref(baseline_fn, cpu_inputs, case_attrs))

            io_dir = work_dir / ".multiops-runner" / "io" / case_id
            dirty_bin_path = None
            dirty_matches_primary = False
            run_hashes = []
            bitwise_identical = True
            if use_worker:
                actual_list, worker_meta = _run_isolated_worker(
                    args,
                    case_spec,
                    cpu_inputs,
                    io_dir,
                    reset_patterns if determinism_enabled else None,
                )
                actual_raw = actual_list
                if determinism_enabled:
                    det_meta = worker_meta.get("determinism") if isinstance(worker_meta, dict) else None
                    if not isinstance(det_meta, dict):
                        raise RuntimeError("isolated worker did not report determinism metadata")
                    run_hashes = [str(h) for h in (det_meta.get("runHashes") or [])]
                    bitwise_identical = bool(det_meta.get("bitwiseIdentical", True))
                    dirty_bin_path = io_dir / "dirty_outputs.bin"
                    dirty_matches_primary = (
                        bool(worker_meta.get("dirtyMatchesPrimary", False))
                        if isinstance(worker_meta, dict)
                        else False
                    )
            else:
                npu_inputs = [t.to(device) for t in cpu_inputs]
                output_specs = [
                    (tuple(int(x) for x in spec["shape"]), _dtype_from_name(spec["dtype"]))
                    for spec in case_spec["outputs"]
                ]
                if determinism_enabled:
                    primary_outputs = None
                    primary_payload_bytes = None
                    first_dirty_nan_outputs = None
                    first_dirty_outputs = None
                    for run_idx, pat in enumerate(reset_patterns):
                        run_inputs = [t.clone() for t in npu_inputs]
                        if abi_version >= 1:
                            run_raw = candidate_fn(
                                *run_inputs,
                                output_specs=output_specs,
                                attrs=case_attrs,
                                gm_init_mode=pat,
                            )
                        else:
                            run_raw = candidate_fn(*run_inputs)
                        if hasattr(torch, "npu") and torch.npu.is_available():
                            torch.npu.synchronize()
                        outputs_run = _normalize_tensor_outputs(run_raw)
                        payload_bytes = b"".join(_tensor_to_raw_bytes(t) for t in outputs_run)
                        run_hashes.append(hashlib.sha256(payload_bytes).hexdigest())
                        if run_idx == 0:
                            primary_outputs = outputs_run
                            primary_payload_bytes = payload_bytes
                        if payload_bytes != primary_payload_bytes:
                            bitwise_identical = False
                        if pat == "dirty_nan" and first_dirty_nan_outputs is None:
                            first_dirty_nan_outputs = outputs_run
                        if pat.startswith("dirty_") and first_dirty_outputs is None:
                            first_dirty_outputs = outputs_run
                    actual_raw = primary_outputs
                    dirty_outputs = (
                        first_dirty_nan_outputs
                        if first_dirty_nan_outputs is not None
                        else first_dirty_outputs
                    )
                    dirty_bin_path = io_dir / "dirty_outputs.bin"
                    if dirty_outputs is not None:
                        dirty_payload_bytes = b"".join(
                            _tensor_to_raw_bytes(t) for t in dirty_outputs
                        )
                        if dirty_payload_bytes == primary_payload_bytes:
                            dirty_matches_primary = True
                        else:
                            io_dir.mkdir(parents=True, exist_ok=True)
                            dirty_bin_path.write_bytes(dirty_payload_bytes)
                else:
                    if abi_version >= 1:
                        actual_raw = candidate_fn(
                            *npu_inputs, output_specs=output_specs, attrs=case_attrs
                        )
                    else:
                        actual_raw = candidate_fn(*npu_inputs)
                    if hasattr(torch, "npu") and torch.npu.is_available():
                        torch.npu.synchronize()
        except Exception as exc:
            if executed_ids and executed_ids[-1] == case_id:
                pass
            _emit({
                "passed": False,
                "cases": case_results,
                "worstMaxRelError": worst_rel,
                "worstMaxAbsError": worst_abs,
                "worstRmse": worst_rmse,
                "worstAbsErrorBalance": worst_abs_eb,
                "failedCaseIds": failed_case_ids + [case_id],
                "executedCaseIds": executed_ids,
                "toolFailure": True,
                "error": f"case '{case_id}' failed to execute: {exc}",
            })
            sys.exit(3)

        actual_list = _normalize_tensor_outputs(actual_raw)
        ev = _evaluate_case_outputs(case_spec, golden_list, baseline_list, actual_list)
        case_results.append({
            "caseId": case_id,
            "passed": ev["passed"],
            "totalElements": ev["totalElements"],
            "hasNanOrInf": ev["hasNanOrInf"],
            "elementwiseFailCount": ev["elementwiseFailCount"],
            "maxRelError": ev["maxRelError"],
            "maxAbsError": ev["maxAbsError"],
            "rmse": ev["rmse"],
            "rmseBaseline": ev["rmseBaseline"],
            "errorBalance": ev["errorBalance"],
            "reason": ev.get("reason"),
        })
        if not ev["passed"]:
            failed_case_ids.append(case_id)
        worst_rel = max(worst_rel, ev["maxRelError"])
        worst_abs = max(worst_abs, ev["maxAbsError"])
        worst_rmse = max(worst_rmse, ev["rmse"])
        worst_abs_eb = max(worst_abs_eb, ev["absErrorBalance"])
        if determinism_enabled:
            gm_cases_checked += 1
            if dirty_matches_primary:
                ev_dirty = ev
                if ev_dirty["passed"]:
                    gm_cases_passed += 1
                else:
                    dirty_failed_case_ids.append(case_id)
                if ev_dirty["hasNanOrInf"] or (ev["passed"] and not ev_dirty["passed"]):
                    poison_residue_detected = True
            else:
                dirty_payload = (
                    dirty_bin_path.read_bytes()
                    if (dirty_bin_path is not None and dirty_bin_path.is_file())
                    else None
                )
                if dirty_payload is not None or expect_dirty:
                    if dirty_payload is None:
                        dirty_failed_case_ids.append(case_id)
                        poison_residue_detected = True
                    else:
                        dirty_actual = []
                        consumed = 0
                        try:
                            for spec in case_spec["outputs"]:
                                dtype = _dtype_from_name(spec["dtype"])
                                byte_count = _element_size(dtype)
                                for dim in spec["shape"]:
                                    byte_count *= int(dim)
                                chunk = dirty_payload[consumed : consumed + byte_count]
                                if len(chunk) != byte_count:
                                    raise ValueError(
                                        f"dirty output payload truncated for '{spec['name']}'"
                                    )
                                dirty_actual.append(
                                    _raw_bytes_to_tensor(bytes(chunk), dtype, spec["shape"]).clone()
                                )
                                consumed += byte_count
                            if consumed != len(dirty_payload):
                                raise ValueError("dirty output payload has trailing bytes")
                            ev_dirty = _evaluate_case_outputs(
                                case_spec, golden_list, baseline_list, dirty_actual
                            )
                        except Exception as dirty_exc:
                            dirty_failed_case_ids.append(case_id)
                            poison_residue_detected = True
                        else:
                            if ev_dirty["passed"]:
                                gm_cases_passed += 1
                            else:
                                dirty_failed_case_ids.append(case_id)
                            if ev_dirty["hasNanOrInf"] or (ev["passed"] and not ev_dirty["passed"]):
                                poison_residue_detected = True
                else:
                    gm_cases_passed += 1
            case_run_hashes[case_id] = run_hashes
            if (
                not bitwise_identical
                or len(set(run_hashes)) > 1
                or len(run_hashes) != len(reset_patterns)
            ):
                mismatched_case_ids.append(case_id)

    print("MULTIOPS_EXECUTED_CASES=" + ",".join(executed_ids))
    contract_mismatch_reason = next((r.get("reason") for r in case_results if r.get("reason")), None)
    _emit({
        "passed": len(failed_case_ids) == 0 and len(case_results) == len(selected),
        "cases": case_results,
        "worstMaxRelError": worst_rel,
        "worstMaxAbsError": worst_abs,
        "worstRmse": worst_rmse,
        "worstAbsErrorBalance": worst_abs_eb,
        "failedCaseIds": failed_case_ids,
        "executedCaseIds": executed_ids,
        "abiVersion": abi_version,
        "device": report_device,
        "soSha256": loaded_so_sha256,
        "manifestSha256": frozen_manifest_sha256,
        "toolFailure": False,
        **({"error": contract_mismatch_reason} if contract_mismatch_reason else {}),
        **({
            "gmDirtyInit": {
                "passed": (
                    gm_cases_checked == gm_cases_passed
                    and len(dirty_failed_case_ids) == 0
                    and not poison_residue_detected
                ),
                "patternsTested": reset_patterns,
                "casesChecked": gm_cases_checked,
                "casesPassed": gm_cases_passed,
                "failedCaseIds": dirty_failed_case_ids,
                "poisonResidueDetected": poison_residue_detected,
            },
            "determinism": {
                "passed": len(mismatched_case_ids) == 0,
                "runs": len(reset_patterns),
                "resetPatterns": reset_patterns,
                "casesChecked": len(case_results),
                "mismatchedCaseIds": mismatched_case_ids,
                "perCaseHashes": case_run_hashes,
            },
        } if determinism_enabled else {}),
    })


if __name__ == "__main__":
    main()
`;
}

/**
 * Generate the A5 stream-synchronized benchmark script (`benchmark_stream_sync.py`)
 * driven by the same explicit frozen case manifest as the double-golden verifier.
 */
export function buildA5StreamSyncBenchScript(
  contract: FrozenSpecContract,
  opts: { warmupRuns: number; repeatRuns: number },
  manifest?: CaseManifest,
): string {
  const operatorName = JSON.stringify(contract.operatorName);
  const resolvedManifest = resolveManifestForContract(contract, manifest);
  const manifestJson = JSON.stringify(resolvedManifest);
  const attributesJson = JSON.stringify(contract.attributes ?? {});

  return `#!/usr/bin/env python3
"""Auto-generated Ascend A5 stream-synchronized benchmark for ${contract.operatorName}."""

import argparse
import ctypes
import hashlib
import json
import math
import statistics
import sys
import time
from pathlib import Path

import torch
try:
    import torch_npu  # noqa: F401
except ImportError:
    torch_npu = None

OPERATOR_NAME = ${operatorName}
ATTRIBUTES = json.loads(${JSON.stringify(attributesJson)})
MANIFEST = json.loads(${JSON.stringify(manifestJson)})
CASES = MANIFEST["cases"]
DEFAULT_WARMUP_RUNS = ${Math.max(0, Math.trunc(opts.warmupRuns))}
DEFAULT_REPEAT_RUNS = ${Math.max(1, Math.trunc(opts.repeatRuns))}
JSON_BEGIN = ${JSON.stringify(MULTIOPS_JSON_BEGIN_MARKER)}
JSON_END = ${JSON.stringify(MULTIOPS_JSON_END_MARKER)}


${buildPythonDtypeAndTensorHelpers()}


${buildPythonAbiV2LoaderBlock()}


def _sync_device():
    if hasattr(torch, "npu") and torch.npu.is_available():
        torch.npu.synchronize()


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _select_cases(cases: list, *, smoke_only: bool, max_cases: int, requested_ids):
    if requested_ids:
        wanted = [cid for cid in str(requested_ids).split(",") if cid]
        known = {c["caseId"]: c for c in cases}
        missing = [cid for cid in wanted if cid not in known]
        if missing:
            raise ValueError(f"Requested verification case ID(s) not found in manifest: {missing}")
        return [known[cid] for cid in wanted]
    if not smoke_only and max_cases <= 0:
        return list(cases)
    limit = max_cases if max_cases > 0 else 2
    selected = []
    for cid in (MANIFEST.get("primaryCaseId"), MANIFEST.get("tailCaseId"), MANIFEST.get("boundaryCaseId")):
        if cid is None:
            continue
        for c in cases:
            if c["caseId"] == cid and c not in selected and len(selected) < limit:
                selected.append(c)
    for c in cases:
        if len(selected) >= limit:
            break
        if c not in selected:
            selected.append(c)
    return selected[:limit]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--frozen-dir", default="")
    parser.add_argument("--so", default="")
    parser.add_argument("--abi-version", type=int, default=0)
    parser.add_argument("--warmup", type=int, default=DEFAULT_WARMUP_RUNS)
    parser.add_argument("--repeat", type=int, default=DEFAULT_REPEAT_RUNS)
    parser.add_argument("--case-ids", default="")
    parser.add_argument("--expect-so-sha256", default="")
    parser.add_argument("--expect-frozen-sha256", default="")
    parser.add_argument("--require-npu", action="store_true")
    args = parser.parse_args()
    WARMUP_RUNS = max(0, int(args.warmup))
    REPEAT_RUNS = max(1, int(args.repeat))

    work_dir = Path(args.work_dir)
    if hasattr(torch, "npu") and torch.npu.is_available():
        torch.npu.set_device(0)
    device = "npu:0" if (hasattr(torch, "npu") and torch.npu.is_available()) else "cpu"
    if args.require_npu and device == "cpu":
        raise RuntimeError("benchmark fell back to CPU; real-device profiling requires NPU")

    frozen_dir = Path(args.frozen_dir) if args.frozen_dir else (work_dir / "frozen")
    frozen_manifest_sha256 = ""
    manifest_path = frozen_dir / "manifest.sha256"
    if manifest_path.is_file():
        frozen_manifest_sha256 = _sha256_file(manifest_path)
    if args.expect_frozen_sha256:
        if not frozen_manifest_sha256:
            raise RuntimeError(f"frozen manifest is missing: {manifest_path}")
        if frozen_manifest_sha256 != args.expect_frozen_sha256:
            raise RuntimeError(
                f"frozen manifest SHA-256 mismatch: read {frozen_manifest_sha256}, expected {args.expect_frozen_sha256}"
            )
    loaded_so_sha256 = ""
    if args.expect_so_sha256:
        if not args.so:
            raise RuntimeError("expected artifact SHA-256 was provided without an --so path")
        loaded_so_sha256 = _sha256_file(Path(args.so))
        if loaded_so_sha256 != args.expect_so_sha256:
            raise RuntimeError(
                f"candidate library SHA-256 mismatch: opened {loaded_so_sha256}, expected {args.expect_so_sha256}"
            )

    eps_default = float(ATTRIBUTES.get("eps", 1e-6))
    forced_abi = int(args.abi_version) if int(args.abi_version) > 0 else None
    candidate_fn, abi_version = _load_candidate_runner(
        work_dir,
        eps_default,
        so_path=(args.so or None),
        forced_abi=forced_abi,
    )

    executed_ids = []
    all_samples_us = []
    per_case_latencies_us = {}
    case_medians = []
    primary_latency_us = None
    primary_samples_us = []

    selected_cases = _select_cases(
        CASES,
        smoke_only=False,
        max_cases=0,
        requested_ids=args.case_ids,
    )
    for case_spec in selected_cases:
        case_id = case_spec["caseId"]
        case_attrs = dict(case_spec.get("attrs") or {})
        torch.manual_seed(int(case_spec.get("seed", MANIFEST.get("randomSeed", 2026))))
        cpu_inputs = [
            _make_input_tensor(spec["shape"], _dtype_from_name(spec["dtype"]), case_spec)
            for spec in case_spec["inputs"]
        ]
        # The manifest is explicit, so the benchmark process never opens the golden
        # reference; the candidate-only process stays outside the reference domain.
        output_specs = [
            (tuple(int(x) for x in spec["shape"]), _dtype_from_name(spec["dtype"]))
            for spec in case_spec["outputs"]
        ]

        npu_inputs = [t.to(device).contiguous() for t in cpu_inputs]
        use_device_events = device.startswith("npu") and hasattr(torch, "npu")

        if hasattr(candidate_fn, "prepare"):
            # Allocate outputs, descriptors, attrs and stream once before warmup. The
            # timed closure below only issues the launch call.
            _prepared_launch = candidate_fn.prepare(
                *npu_inputs, output_specs=output_specs, attrs=case_attrs
            )

            def _launch_kernel():
                return _prepared_launch()
        else:
            def _launch_kernel():
                if abi_version >= 1:
                    return candidate_fn(*npu_inputs, output_specs=output_specs, attrs=case_attrs)
                return candidate_fn(*npu_inputs)

        # Warmup keeps allocation, copy and ctypes preparation outside the timed region.
        for _ in range(WARMUP_RUNS):
            _launch_kernel()
        _sync_device()

        case_samples = []
        for _ in range(REPEAT_RUNS):
            _sync_device()
            if use_device_events:
                start_event = torch.npu.Event(enable_timing=True)
                end_event = torch.npu.Event(enable_timing=True)
                start_event.record()
                _launch_kernel()
                end_event.record()
                torch.npu.synchronize()
                elapsed_us = start_event.elapsed_time(end_event) * 1000.0
            else:
                start_ns = time.perf_counter_ns()
                _launch_kernel()
                _sync_device()
                elapsed_us = (time.perf_counter_ns() - start_ns) / 1000.0
            case_samples.append(max(0.001, elapsed_us))

        case_median = float(statistics.median(case_samples))
        per_case_latencies_us[case_id] = case_median
        case_medians.append(case_median)
        executed_ids.append(case_id)
        if case_id == MANIFEST.get("primaryCaseId"):
            primary_latency_us = case_median
            primary_samples_us = list(case_samples)

    if primary_latency_us is None:
        primary_latency_us = float(statistics.median(case_medians))
        primary_samples_us = list(case_medians)

    median_us = float(statistics.median(case_medians))
    geo_mean_us = float(math.exp(sum(math.log(m) for m in case_medians) / len(case_medians)))
    print("MULTIOPS_EXECUTED_CASES=" + ",".join(executed_ids))
    print(JSON_BEGIN)
    print(json.dumps({
        "warmupRuns": WARMUP_RUNS,
        "repeatRuns": REPEAT_RUNS,
        "samplesUs": primary_samples_us,
        "medianLatencyUs": primary_latency_us,
        "allSamplesUs": all_samples_us,
        "geoMeanLatencyUs": geo_mean_us,
        "primaryShapeLatencyUs": primary_latency_us if primary_latency_us is not None else median_us,
        "perCaseLatenciesUs": per_case_latencies_us,
        "executedCaseIds": executed_ids,
        "validMeasurements": True,
        "abiVersion": abi_version,
        "device": device,
        "soSha256": loaded_so_sha256,
        "manifestSha256": frozen_manifest_sha256,
        "timing": {
            "protocolVersion": "2",
            "method": "npu_event" if use_device_events else "host_sync",
            "primaryCaseId": MANIFEST.get("primaryCaseId"),
            "samplesUs": primary_samples_us,
            "caseMediansUs": per_case_latencies_us,
            "warmupRuns": WARMUP_RUNS,
            "repeatRuns": REPEAT_RUNS,
        },
    }))
    print(JSON_END)


if __name__ == "__main__":
    main()
`;
}



/**
 * Generate a legacy ABI v1 host harness for a known old RmsNorm project (7-argument
 * `launch_op(void* x, void* weight, void* y, int64_t rows, int64_t cols, float eps, void* stream)`).
 * Used by the runners when their explicit ABI probe reports version 1. It never includes the
 * v2 descriptor header, so the 6-argument v2 signature cannot be called accidentally.
 */
export function buildA5LegacyBenchMain(
  contract: FrozenSpecContract,
  manifest: CaseManifest,
): string {
  const family = classifyA5OperatorFamily(contract.operatorName);
  if (family !== 'rmsnorm') {
    throw new Error(
      `Legacy ABI v1 harness is only defined for known RmsNorm projects, got "${contract.operatorName}"`,
    );
  }
  if (contract.inputs.length < 1 || contract.inputs.length > 2 || contract.outputs.length !== 1) {
    throw new Error('Legacy ABI v1 supports one optional weight input and exactly one output');
  }
  interface LegacyCase {
    caseId: string;
    rows: number;
    cols: number;
    hasWeight: boolean;
    dtype: number;
    eps: number;
  }
  const cases: LegacyCase[] = manifest.cases.map((caseEntry) => {
    const x = caseEntry.inputs[0]!;
    const cols = x.shape[x.shape.length - 1]!;
    const rows = x.shape.reduce((acc, d) => acc * d, 1) / cols;
    const y = caseEntry.outputs[0]!;
    const dtypeCode = mapDtypeToAbiCode(x.dtype);
    if (dtypeCode < 0 || dtypeCode > 2) {
      throw new Error(`Legacy ABI v1 supports only FP16/BF16/FP32, got ${x.dtype}`);
    }
    if (mapDtypeToAbiCode(y.dtype) !== dtypeCode) {
      throw new Error('Legacy ABI v1 requires input/output dtype equality');
    }
    if (y.shape.reduce((acc, d) => acc * d, 1) !== rows * cols) {
      throw new Error('Legacy ABI v1 output numel must equal rows*cols');
    }
    const weight = caseEntry.inputs[1];
    if (weight !== undefined) {
      if (mapDtypeToAbiCode(weight.dtype) !== dtypeCode) {
        throw new Error('Legacy ABI v1 requires every input/output to share one dtype');
      }
      if (weight.shape.reduce((acc, d) => acc * d, 1) !== cols) {
        throw new Error('Legacy ABI v1 weight numel must equal cols');
      }
    }
    const epsValue = caseEntry.attrs.eps;
    const eps =
      typeof epsValue === 'number' && Number.isFinite(epsValue) ? epsValue : 1e-6;
    return {
      caseId: caseEntry.caseId,
      rows,
      cols,
      hasWeight: weight !== undefined,
      dtype: dtypeCode,
      eps,
    };
  });
  const caseLiteral = cases
    .map(
      (c) =>
        `  {"${escapeCppStringLiteral(c.caseId)}", ${c.rows}, ${c.cols}, ${c.hasWeight ? 1 : 0}, ${c.dtype}, ${cppFloatLiteral(c.eps)}}`,
    )
    .join(',\n');

  return `#include <acl/acl.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

// Explicit legacy ABI v1 adapter: seven positional arguments, no MultiOpsTensorDesc.
extern "C" int launch_op(void* x, void* weight, void* y,
                         int64_t rows, int64_t cols, float eps, void* stream);

struct LegacyCase {
  const char* caseId;
  int64_t rows;
  int64_t cols;
  int32_t hasWeight;
  int32_t dtype;
  float eps;
};

static const LegacyCase kCases[] = {
${caseLiteral}
};

static size_t legacy_elem_size(int32_t dtype) {
  if (dtype == 0 || dtype == 1) return 2;
  if (dtype == 2) return 4;
  return 0;
}

static void legacy_fill(std::vector<uint8_t>& buf, int32_t dtype, int64_t numel) {
  const size_t elem = legacy_elem_size(dtype);
  buf.assign(static_cast<size_t>(numel) * elem, 0);
  if (dtype == 0) {
    uint16_t* p = reinterpret_cast<uint16_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 0x3c00;
  } else if (dtype == 1) {
    uint16_t* p = reinterpret_cast<uint16_t*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 0x3f80;
  } else {
    float* p = reinterpret_cast<float*>(buf.data());
    for (int64_t i = 0; i < numel; i++) p[i] = 1.0f;
  }
}

int main(int argc, char** argv) {
  int warmup = 0;
  int repeat = 1;
  std::string caseIdsCsv;
  std::string artifactPath;
  for (int i = 1; i < argc; i++) {
    if (std::strcmp(argv[i], "--warmup") == 0 && i + 1 < argc) warmup = std::atoi(argv[++i]);
    else if (std::strcmp(argv[i], "--repeat") == 0 && i + 1 < argc) repeat = std::max(1, std::atoi(argv[++i]));
    else if (std::strcmp(argv[i], "--case-ids") == 0 && i + 1 < argc) caseIdsCsv = argv[++i];
    else if (std::strcmp(argv[i], "--artifact-path") == 0 && i + 1 < argc) artifactPath = argv[++i];
  }

  std::vector<const LegacyCase*> selected;
  if (caseIdsCsv.empty()) {
    for (const auto& c : kCases) selected.push_back(&c);
  } else {
    size_t start = 0;
    while (start <= caseIdsCsv.size()) {
      size_t comma = caseIdsCsv.find(',', start);
      std::string want = caseIdsCsv.substr(start, comma == std::string::npos ? std::string::npos : comma - start);
      if (!want.empty()) {
        bool found = false;
        for (const auto& c : kCases) {
          if (want == c.caseId) { selected.push_back(&c); found = true; break; }
        }
        if (!found) {
          std::fprintf(stderr, "[multiops_bench_v1] ERROR: requested case id '%s' not present\\n", want.c_str());
          return 3;
        }
      }
      if (comma == std::string::npos) break;
      start = comma + 1;
    }
  }
  if (selected.empty()) {
    std::fprintf(stderr, "[multiops_bench_v1] ERROR: no cases selected\\n");
    return 3;
  }

  if (aclInit(nullptr) != ACL_ERROR_NONE) return 1;
  if (aclrtSetDevice(0) != ACL_ERROR_NONE) { aclFinalize(); return 1; }
  aclrtStream stream = nullptr;
  if (aclrtCreateStream(&stream) != ACL_ERROR_NONE) { aclrtResetDevice(0); aclFinalize(); return 1; }

  int exitCode = 0;
  std::string executed;
  for (const LegacyCase* c : selected) {
    const size_t elem = legacy_elem_size(c->dtype);
    if (elem == 0) { std::fprintf(stderr, "unsupported dtype %d\\n", c->dtype); exitCode = 1; break; }
    const int64_t xNumel = c->rows * c->cols;
    std::vector<uint8_t> hostX, hostW;
    legacy_fill(hostX, c->dtype, xNumel);
    if (c->hasWeight) legacy_fill(hostW, c->dtype, c->cols);
    void* devX = nullptr; void* devW = nullptr; void* devY = nullptr;
    const size_t xBytes = static_cast<size_t>(xNumel) * elem;
    const size_t wBytes = c->hasWeight ? static_cast<size_t>(c->cols) * elem : 0;
    if (aclrtMalloc(&devX, xBytes, ACL_MEM_MALLOC_HUGE_FIRST) != ACL_ERROR_NONE ||
        aclrtMemcpy(devX, xBytes, hostX.data(), xBytes, ACL_MEMCPY_HOST_TO_DEVICE) != ACL_ERROR_NONE ||
        aclrtMalloc(&devY, xBytes, ACL_MEM_MALLOC_HUGE_FIRST) != ACL_ERROR_NONE) {
      exitCode = 1; break;
    }
    if (c->hasWeight) {
      if (aclrtMalloc(&devW, wBytes, ACL_MEM_MALLOC_HUGE_FIRST) != ACL_ERROR_NONE ||
          aclrtMemcpy(devW, wBytes, hostW.data(), wBytes, ACL_MEMCPY_HOST_TO_DEVICE) != ACL_ERROR_NONE) {
        exitCode = 1; break;
      }
    }
    void* weightPtr = c->hasWeight ? devW : devX;
    for (int w = 0; w < warmup; w++) {
      const int rc = launch_op(devX, weightPtr, devY, c->rows, c->cols, c->eps, stream);
      if (rc != 0) { std::fprintf(stderr, "legacy launch rejected case %s rc=%d\\n", c->caseId, rc); exitCode = 1; break; }
    }
    if (exitCode == 0 && aclrtSynchronizeStream(stream) != ACL_ERROR_NONE) exitCode = 1;
    for (int r = 0; exitCode == 0 && r < repeat; r++) {
      const int rc = launch_op(devX, weightPtr, devY, c->rows, c->cols, c->eps, stream);
      if (rc != 0) { std::fprintf(stderr, "legacy launch rejected case %s rc=%d\\n", c->caseId, rc); exitCode = 1; break; }
    }
    if (exitCode == 0 && aclrtSynchronizeStream(stream) != ACL_ERROR_NONE) exitCode = 1;
    aclrtFree(devX); if (devW) aclrtFree(devW); aclrtFree(devY);
    if (exitCode != 0) break;
    if (!executed.empty()) executed += ",";
    executed += c->caseId;
  }
  aclrtDestroyStream(stream);
  aclrtResetDevice(0);
  aclFinalize();
  if (exitCode != 0) return exitCode;
  std::printf("multiops_bench ok (%zu cases: %s) abi=1 artifact=%s\\n", selected.size(), executed.c_str(), artifactPath.c_str());
  return 0;
}
`;
}
