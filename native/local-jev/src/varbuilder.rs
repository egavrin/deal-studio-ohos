//! A VarBuilder over QTensors with a zero-copy static constructor.
//!
//! The candle-transformers `quantized_var_builder::VarBuilder` is copied here
//! (the API is identical: `pp`/`get`/`get_no_shape`) plus
//! `from_gguf_static`: the tensor map is built with `Content::tensor_static`
//! over a `&'static [u8]` buffer (e.g. `include_bytes!` asset pages), so the
//! weight blocks borrow the binary's pages instead of being copied into the
//! heap. The numerics are bit-identical by construction.
use std::collections::HashMap;
use std::sync::Arc;

use candle_core::quantized::{gguf_file, QTensor};
use candle_core::{Device, Result, Shape};

#[derive(Clone)]
pub struct VarBuilder {
    data: Arc<HashMap<String, Arc<QTensor>>>,
    path: Vec<String>,
}

impl VarBuilder {
    /// The zero-copy constructor over a static gguf buffer.
    pub fn from_gguf_static(buffer: &'static [u8], _device: &Device) -> Result<Self> {
        let mut cursor = std::io::Cursor::new(buffer);
        let content = gguf_file::Content::read(&mut cursor)?;
        let mut data = HashMap::new();
        for tensor_name in content.tensor_infos.keys() {
            let tensor = content.tensor_static(buffer, tensor_name)?;
            data.insert(tensor_name.to_string(), Arc::new(tensor));
        }
        Ok(Self { data: Arc::new(data), path: Vec::new() })
    }

    pub fn pp<S: ToString>(&self, s: S) -> Self {
        let mut path = self.path.clone();
        path.push(s.to_string());
        Self { data: self.data.clone(), path }
    }

    fn path(&self, tensor_name: &str) -> String {
        if self.path.is_empty() {
            tensor_name.to_string()
        } else {
            [&self.path.join("."), tensor_name].join(".")
        }
    }

    pub fn contains_key(&self, name: &str) -> bool {
        self.data.contains_key(&self.path(name))
    }

    pub fn get<S: Into<Shape>>(&self, s: S, name: &str) -> Result<Arc<QTensor>> {
        let path = self.path(name);
        match self.data.get(&path) {
            Some(tensor) => {
                let shape = s.into();
                let tensor_shape = tensor.shape();
                if shape != *tensor_shape {
                    let expected_shape = Shape::from(&shape);
                    candle_core::bail!(
                        "shape mismatch for {path}: expected {expected_shape:?}, got {tensor_shape:?}"
                    )
                }
                Ok(tensor.clone())
            },
            None => candle_core::bail!("cannot find tensor {path}"),
        }
    }

    pub fn get_no_shape(&self, name: &str) -> Result<Arc<QTensor>> {
        let path = self.path(name);
        match self.data.get(&path) {
            Some(tensor) => Ok(tensor.clone()),
            None => candle_core::bail!("cannot find tensor {path}"),
        }
    }

    pub fn device(&self) -> &Device {
        // The static path is CPU-only.
        static DEVICE: Device = Device::Cpu;
        &DEVICE
    }
}

/// The quantized linear over the static VarBuilder (mirrors
/// candle-transformers' quantized_nn::linear). The gguf stores weights as
/// [out, in]; the get asks in that order (the same convention
/// with_tracing::QMatMul::new lands on through its parameter double-swap).
pub fn linear(in_dim: usize, out_dim: usize, vb: VarBuilder) -> Result<candle_transformers::quantized_nn::Linear> {
    let weight = vb.get((out_dim, in_dim), "weight")?;
    let bias = match vb.get_no_shape("bias") {
        Ok(bias) => Some(bias.dequantize(vb.device())?),
        Err(_) => None,
    };
    candle_transformers::quantized_nn::Linear::from_arc(weight, bias)
}

/// The quantized layernorm (mirrors quantized_nn::layer_norm, bias required).
pub fn layer_norm(size: usize, eps: f64, vb: VarBuilder) -> Result<candle_nn::LayerNorm> {
    let weight = vb.get(size, "weight")?.dequantize(vb.device())?;
    let bias = vb.get(size, "bias")?.dequantize(vb.device())?;
    Ok(candle_nn::LayerNorm::new(weight, bias, eps))
}

/// The bias-less quantized layernorm.
pub fn layer_norm_no_bias(size: usize, eps: f64, vb: VarBuilder) -> Result<candle_nn::LayerNorm> {
    let weight = vb.get(size, "weight")?.dequantize(vb.device())?;
    Ok(candle_nn::LayerNorm::new_no_bias(weight, eps))
}

/// The bias-less quantized linear (the [out, in] gguf convention).
pub fn linear_no_bias(in_dim: usize, out_dim: usize, vb: VarBuilder) -> Result<candle_transformers::quantized_nn::Linear> {
    let weight = vb.get((out_dim, in_dim), "weight")?;
    candle_transformers::quantized_nn::Linear::from_arc(weight, None)
}
