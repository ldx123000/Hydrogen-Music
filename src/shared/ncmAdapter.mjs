export function createNcmAdapter(axios) {
    const http = axios.getAdapter(axios.defaults.adapter)
    const { AxiosError } = axios

    return async function request(config) {
        // FormData 需要浏览器设置 multipart 边界，不能通过 Electron 复制 Blob。
        if (typeof windowApi === 'undefined' || !windowApi.requestNcmApi || config.data instanceof FormData) {
            return http(config)
        }

        let response
        try {
            response = await windowApi.requestNcmApi({
                url: new URL(config.url, config.baseURL).toString(),
                method: config.method,
                params: config.params || {},
                data: config.data,
                headers: axios.AxiosHeaders.from(config.headers).toJSON(),
                timeout: config.timeout,
                responseType: config.responseType,
            })
        } catch (error) {
            if (error instanceof AxiosError) throw error
            throw new AxiosError(error.message, AxiosError.ERR_NETWORK, config, null, error.response)
        }

        const result = {
            data: response.data,
            status: Number(response.status) || 500,
            statusText: response.statusText || '',
            headers: response.headers || {},
            config,
            request: null,
        }
        const validateStatus = config.validateStatus || (status => status >= 200 && status < 300)
        if (!validateStatus(result.status)) {
            const code = result.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST
            throw new AxiosError(`Request failed with status code ${result.status}`, code, config, null, result)
        }
        return result
    }
}
