/** 大任务直接读入自有缓冲，避免每帧 ImageData 的原生后备区等待 GC。 */
export function createGifReadback(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false })
  if (!gl) throw new Error('无法创建 GIF 抓帧读取器')
  try {
    const shader = (type: number, source: string) => {
      const result = gl.createShader(type)!
      gl.shaderSource(result, source)
      gl.compileShader(result)
      if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) throw new Error('无法初始化 GIF 抓帧着色器')
      return result
    }
    const vertex = shader(gl.VERTEX_SHADER, 'attribute vec2 p; varying highp vec2 uv; void main(){ uv=(p+1.0)*0.5; gl_Position=vec4(p,0,1); }')
    const fragment = shader(gl.FRAGMENT_SHADER, 'precision mediump float; varying highp vec2 uv; uniform sampler2D image; void main(){ gl_FragColor=texture2D(image,uv); }')
    const program = gl.createProgram()!
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('无法初始化 GIF 抓帧程序')
    const buffer = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    gl.useProgram(program)
    const position = gl.getAttribLocation(program, 'p')
    gl.enableVertexAttribArray(position)
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
    const texture = () => {
      const result = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, result)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      return result
    }
    const output = texture()
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    const framebuffer = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, output, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('无法创建 GIF 抓帧缓冲')
    const input = texture()
    gl.disable(gl.DITHER)
    gl.viewport(0, 0, width, height)
    let disposed = false
    return {
      read(source: HTMLCanvasElement, pixels: Uint8ClampedArray): Uint8ClampedArray {
        gl.bindTexture(gl.TEXTURE_2D, input)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels.buffer))
        if (gl.getError() !== gl.NO_ERROR) throw new Error('GIF 抓帧读取失败')
        return pixels
      },
      dispose() {
        if (disposed) return
        disposed = true
        gl.deleteTexture(input)
        gl.deleteTexture(output)
        gl.deleteFramebuffer(framebuffer)
        gl.deleteBuffer(buffer)
        gl.deleteProgram(program)
        gl.deleteShader(vertex)
        gl.deleteShader(fragment)
        gl.getExtension('WEBGL_lose_context')?.loseContext()
        canvas.width = canvas.height = 0
      },
    }
  } catch (err) {
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    canvas.width = canvas.height = 0
    throw err
  }
}
