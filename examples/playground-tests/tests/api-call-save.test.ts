import { Test, ApiCall, AssertThat } from '@tomationjs/dsl'

const API = 'https://jsonplaceholder.typicode.com'

Test('ApiCall save — save a response field and use it in a later step', () => {
  // Step 1: fetch post 1 and save its id to context
  ApiCall(`${API}/posts/1`)
    .method('GET')
    .status(200)
    .save('postId', 'id')
  // Step 2: verify the saved postId value
  AssertThat('{{ctx.postId}}').isEqual('1')
  // Step 3: use {{ctx.postId}} in the URL of a subsequent request — proves the token resolves
  ApiCall(`${API}/posts/{{ctx.postId}}/comments`)
    .method('GET')
    .status(200)
})

Test('ApiCall saveStatus — save the HTTP status code and verify the endpoint is healthy', () => {
  ApiCall(`${API}/posts/1`)
    .method('GET')
    .saveStatus('statusCode')
  // Verify the saved statusCode value
  AssertThat('{{ctx.statusCode}}').isEqual('200')
  // A second call that only proceeds if the runtime resolves {{ctx.statusCode}}
  ApiCall(`${API}/users/1`)
    .method('GET')
    .status(200)
})
